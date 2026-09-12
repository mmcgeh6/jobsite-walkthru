import { useEffect, useId, useMemo, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  useRequestDropboxPush,
  getGetReportQueryKey,
  requestDropboxFolderLink,
} from "@workspace/api-client-react";
import { RetryButton } from "@/components/retry-button";
import { reasonOf } from "@/lib/api-errors";
import { isRetryingAfterFailure } from "@/lib/query-retry";
import { ExternalLink } from "lucide-react";
import type {
  DropboxFolderLinkUnavailableReason,
  DropboxSync,
  Report,
} from "@workspace/api-client-react";
import { Button } from "@/components/ui/button";
import {
  AlertTriangle,
  Check,
  Clock,
  CloudAlert,
  CloudOff,
  RefreshCw,
} from "lucide-react";
import { format, formatDistanceToNow } from "date-fns";

/**
 * Whether TME's Dropbox has the version of this report on screen.
 *
 * The question a PM is actually asking is "does the general contractor have
 * this", and until this panel existed the only person who could answer it was
 * somebody willing to run SQL. A report the sweeper had given up on looked
 * exactly like one that had just been delivered.
 *
 * NO ERROR TEXT FROM DROPBOX REACHES HERE, and that is a decision rather than an
 * omission. The API does not send it: the column behind it carries a third
 * party's prose about the client's own account, and the rest of this product is
 * deliberately generic about failure. What a PM needs is that delivery stopped
 * and that one button restarts it.
 */

interface StatePresentation {
  label: string;
  /** One plain sentence. Never mentions revisions; a PM does not have one. */
  /**
   * `abandonedCount` is passed to EVERY arm even though one uses it, so a
   * future arm cannot silently need it and read a stale closure instead. It is
   * the count of files this report left in folders it has moved away from,
   * which no field on `DropboxSync` can express: the move deletes the delivery
   * row, so the sync object for a re-filed report is indistinguishable from one
   * that was never delivered.
   */
  detail: (sync: DropboxSync, abandonedCount: number) => string;
  Icon: typeof Check;
  /**
   * Colour is never the only carrier. Every state also differs by icon and by
   * wording, because this is read in direct sunlight on a phone, and because
   * roughly one man in twelve cannot separate the red from the green.
   */
  tone: string;
}

const PRESENTATION: Record<DropboxSync["state"], StatePresentation> = {
  off: {
    label: "Not sending",
    detail: () =>
      "Automatic delivery to Dropbox is switched off for this site.",
    Icon: CloudOff,
    tone: "text-muted-foreground",
  },
  excluded: {
    label: "Not sent",
    detail: () =>
      "This report is older than the cutoff for automatic delivery, so it will not be sent on its own. Editing it puts it back in the queue.",
    // Not the alert icon. Nothing is broken and nobody has to act; it is a
    // report from before the feature existed. The alert belongs to `stuck`,
    // where a document really is not reaching the contractor and should be.
    Icon: CloudOff,
    tone: "text-muted-foreground",
  },
  synced: {
    label: "Delivered",
    detail: (sync) =>
      sync.synced_at
        ? `Dropbox has this version, sent ${formatDistanceToNow(new Date(sync.synced_at), { addSuffix: true })}.`
        : "Dropbox has this version.",
    Icon: Check,
    tone: "text-primary",
  },
  pending: {
    label: "Queued",
    // THREE ARMS, not two, and the third exists because re-filing a delivered
    // report makes the second one lie.
    //
    // A move deletes the delivery row outright, so `deriveDropboxSyncStatus`
    // gets no row: `synced_at` is null and `has_stale_copy` is FALSE. That is
    // the same shape as a report nobody has ever delivered, and the plain
    // "Queued" arm says so, two lines above a list naming a copy Dropbox is
    // holding right now. `has_stale_copy` cannot see it, because the row that
    // would have carried the evidence is the row the move removed.
    detail: (sync, abandonedCount) =>
      abandonedCount > 0
        ? "Queued under the new jobsite. The copy from before the move is still in the old jobsite's folder, listed below."
        : sync.has_stale_copy
          ? "Dropbox still has the previous version. The new one goes over a few minutes after your last edit."
          : "Queued. Goes to Dropbox a few minutes after your last edit.",
    Icon: Clock,
    tone: "text-muted-foreground",
  },
  retrying: {
    label: "Trying again",
    detail: (sync) =>
      sync.next_attempt_at
        ? `The last attempt did not go through. Next try ${formatDistanceToNow(new Date(sync.next_attempt_at), { addSuffix: true })}.`
        : "The last attempt did not go through. It will try again on its own.",
    Icon: RefreshCw,
    tone: "text-muted-foreground",
  },
  failing: {
    // "Keeps failing", NOT "Not getting through", and the reason is scanning
    // rather than meaning. Three labels here already begin with "Not"; a
    // fourth pushes the discriminating word to position two or three, in bold
    // mono, on a phone held in daylight. The first word is the one that gets
    // read.
    //
    // It also names REPETITION, which is the only thing separating this from
    // `retrying` above and from `stuck` below, and it does not blame the
    // report: the usual causes are account-wide, so every open report says
    // this at once and "keeps failing" survives that reading where "this
    // report is broken" would not.
    label: "Keeps failing",
    // BRANCHED ON `has_stale_copy` like every other behind-state here, and it
    // is not decoration. The derivation's own comment says why the field
    // exists: the contractor holding last week's report and the contractor
    // holding nothing are different problems. Here they are also different
    // urgencies, which is what the PM does next with this sentence.
    //
    // NO COUNTDOWN, deliberately, even though `next_attempt_at` is often set.
    // `retrying` earns its "next try in X" because waiting IS the right action
    // there. Printing a time here re-tells the exact reassurance this state
    // exists to stop, and the field is frequently null anyway: the recovery
    // sweep clears it for every row waiting longer than a lease, which a
    // report at the ceiling always is.
    detail: (sync) =>
      sync.has_stale_copy
        ? "This has failed several times in a row and is not recovering on its own. Someone needs to check the Dropbox connection. The contractor still has the previous version."
        : "This has failed several times in a row and is not recovering on its own. Someone needs to check the Dropbox connection. The contractor has not received this report.",
    // A DIFFERENT ICON FROM `stuck`, and that is the requirement rather than a
    // preference. This file's own contract is that colour is never the only
    // carrier, and both states are `text-destructive`: sharing the triangle
    // too would leave the wording alone to separate them, for everyone, and
    // leave nothing at all for a reader who cannot separate red. The cloud is
    // also the honest picture: delivery is still in play and the connection is
    // what is wrong.
    Icon: CloudAlert,
    // Destructive rather than a new middle tone. Measured 5.67:1 on this
    // panel's surface, over the 4.5 floor. The palette has no amber, and one
    // that cleared contrast on this near-white page would read brown.
    tone: "text-destructive",
  },
  stuck: {
    label: "Not delivered",
    detail: (sync) =>
      sync.has_stale_copy
        ? "This version has not reached Dropbox and is no longer being retried. The contractor still has the previous one."
        : "This report has not reached Dropbox and is no longer being retried.",
    Icon: AlertTriangle,
    tone: "text-destructive",
  },
};

/**
 * What to say once the server has accepted the request, per state it reported.
 *
 * Keyed by state rather than written once, because "accepted" and "queued" are
 * not the same claim and only the server knows which one is true by the time
 * the write lands.
 */
const ACCEPTED_MESSAGE: Record<DropboxSync["state"], string> = {
  // "on the next pass" named the 30 second sweeper tick and was already
  // loose; the settling window is minutes, so it became a straight
  // misstatement to the one person who can act on it. Says what a PM can
  // actually do something about, and carries no figure to go stale the next
  // time the window moves.
  pending: "Queued. Goes to Dropbox a few minutes after your last edit.",
  excluded: "Recorded, but this report is older than the delivery cutoff.",
  retrying: "Queued. It will be tried again shortly.",
  // Reachable: the sweeper can deliver the report between the press and the
  // write. Saying "queued" here would be wrong in the direction that matters
  // least, and still wrong.
  synced: "Already delivered. Dropbox has this version.",
  // Reachable too: delivery can be switched off in the same window.
  off: "Recorded, but automatic delivery is switched off, so nothing will send it.",
  stuck: "Recorded. This report is still not being retried automatically.",
  // NOT REACHABLE THROUGH THIS RESPONSE, and saying so is the point. The push
  // zeroes BOTH failure counters inside its own transaction and re-reads the
  // row there, so the state it answers with can never be `failing`. The entry
  // exists because the record is exhaustive and dropping a state from it is
  // the failure this table is shaped to prevent; it is not evidence that a
  // path here exists. An earlier draft of this change claimed it was reachable
  // and was wrong.
  failing:
    "Recorded. Delivery is still failing, and someone needs to check the Dropbox connection.",
};

/**
 * A Dropbox https address, or nothing.
 *
 * Mirrors `assertDropboxUrl` on the server rather than trusting it, and the two
 * lines are worth it because of where the value goes: straight into an `href` on
 * the one control in this panel that leaves the page. The server already parses
 * and host-checks, so this is the second half of a belt-and-braces pair, and the
 * cost is nil because the failure state it falls into already exists and already
 * renders. A bare non-empty-string check would let a scheme through that React
 * renders with a warning rather than blocking.
 */
function isDropboxUrl(url: unknown): url is string {
  if (typeof url !== "string" || url === "") return false;
  try {
    const parsed = new URL(url);
    const host = parsed.hostname.toLowerCase();
    return (
      parsed.protocol === "https:" &&
      (host === "dropbox.com" || host.endsWith(".dropbox.com"))
    );
  } catch {
    return false;
  }
}

/**
 * WHAT EACH REFUSAL MEANS ON SCREEN, in one table keyed by the server's reason.
 *
 * ONE RECORD RATHER THAN TWO FUNCTIONS, and the typing is the point rather
 * than the tidiness. `Record<DropboxFolderLinkUnavailableReason, ...>` is keyed
 * by the generated union, so the day the API grows another reason this file
 * fails to COMPILE until somebody decides what it says and whether a Retry can
 * help.
 *
 * WHAT THAT ADDS IS THE COMPILE FAILURE, not a runtime change: both fallbacks
 * below survive deliberately, because a value this bundle has never heard of
 * really is best served by the generic sentence and a Retry. What the two
 * functions this replaces could not do was make anyone NOTICE. They defaulted
 * in opposite directions and silently, so a reason added to the contract paints
 * a sentence about a third party failing next to a control that cannot work,
 * which is precisely the pair this card is fixing, and nothing would have
 * failed to say so.
 *
 * Keyed off the server's `reason`, never off its prose: matching an English
 * sentence would couple this component to wording the API is free to reword,
 * and the reason enum exists on that operation precisely so it does not have
 * to.
 *
 * The three sentences are DIFFERENT on purpose and collapsing any two is the
 * trap. `folder_unknown` and `folder_missing` are both only reachable once a
 * report HAS been delivered, so the panel is already showing a delivery date
 * two rows above; saying nothing has reached Dropbox in either would deny a
 * delivery this panel is itself reporting.
 *
 * `retryable: false` on `folder_missing` is the whole of this arm. Nothing
 * changes until somebody puts the folder back in Dropbox, so a Retry there is
 * a control whose only effect is another identical failure, and it is the one
 * a PM presses hardest. Same argument as `folder_unknown`, whose own server
 * side raises it as permanent for exactly that reason.
 */
const FOLDER_LINK_REFUSALS: Record<
  DropboxFolderLinkUnavailableReason,
  { sentence: string | null; retryable: boolean }
> = {
  // `null` because this one has no sentence of its own and never needed one:
  // the panel does not ask for a link at all while delivery is switched off,
  // so this row exists to keep the table exhaustive rather than to be read.
  // Spelled out rather than given the generic sentence, which would quietly
  // take the offline wording away from a state that can reach it.
  delivery_off: { sentence: null, retryable: true },
  no_folder_yet: {
    sentence: "Nothing has reached Dropbox for this jobsite yet.",
    retryable: true,
  },
  folder_unknown: {
    sentence: "The folder link is not available for this report.",
    retryable: false,
  },
  folder_missing: {
    // PER JOBSITE, not per report, because that is what a Dropbox folder holds:
    // every report for the site plus its walkthroughs.
    //
    // THE SECOND CLAUSE IS LOAD-BEARING, and it is there because of what sits
    // two rows above it. This arm is only reachable once a report HAS been
    // delivered, so the status line is reading "Dropbox has this version, sent
    // three days ago" in the present tense while this line says the folder is
    // gone. Both are true, one about a past delivery and one about the storage
    // now, and a panel that states them as two bare facts asks a PM to
    // reconcile them on a phone. Naming the delivered copy joins them into one
    // story.
    //
    // THE THREE CAUSES, not the consequence, and two earlier drafts got this
    // wrong in the same way. The server proves exactly one thing: nothing is at
    // the path this report was filed under. "No longer in Dropbox" and "Dropbox
    // no longer has it" both read as deletion, and both are simply FALSE for a
    // folder somebody renamed, where every file is still there under a name
    // nothing here can guess. Naming the three causes claims only what was
    // proven, and it is the sentence that tells a PM where to look, which
    // matters on an arm that deliberately offers no control.
    //
    // It also stops contradicting the status line two rows above. This arm is
    // only reachable on a delivered report, so the panel is reading "Dropbox
    // has this version, sent three days ago" at the same time; a sentence
    // asserting the copy is gone puts two conflicting facts in one viewport,
    // while a sentence about the FOLDER moving explains the missing link and
    // leaves the delivery standing.
    //
    // AND IT IS THIS SHORT BECAUSE THE ROW CANNOT GROW. The reason sits inside
    // a row that floors at 44px, so two lines fit and a third pushes the
    // recovery control down the screen. The browser gate measures exactly that
    // and refused a 97 character draft at 390px: the push control moved 1078 to
    // 1082. A longer, clearer sentence is not available here; it costs a
    // control moving under a thumb.
    sentence: "This jobsite's folder was moved, renamed or deleted in Dropbox.",
    retryable: false,
  },
};

/**
 * `Object.hasOwn` rather than a bare index, because the key is a string this
 * server chose and `constructor` or `toString` would otherwise resolve to
 * something inherited and truthy. Nothing reads it that way today, both
 * consumers below pull a field off it, but the guard is what keeps the
 * compile-time exhaustiveness above from quietly stopping at the boundary where
 * a runtime string meets the table.
 */
function folderLinkRefusal(
  error: unknown,
): { sentence: string | null; retryable: boolean } | undefined {
  const reason = reasonOf(error);
  return reason !== undefined && Object.hasOwn(FOLDER_LINK_REFUSALS, reason)
    ? FOLDER_LINK_REFUSALS[reason as DropboxFolderLinkUnavailableReason]
    : undefined;
}

/**
 * Whether pressing Retry could ever change the answer.
 *
 * An unrecognised failure stays retryable, and that default is right rather
 * than lazy: everything that is NOT one of the reasons above is a 502, a
 * timeout or a dropped connection, and every one of those can come out
 * differently on the next attempt.
 */
function folderLinkRetryable(error: unknown): boolean {
  return folderLinkRefusal(error)?.retryable ?? true;
}

/**
 * What to say when the folder link cannot be fetched.
 */
function folderLinkMessage(error: unknown): string {
  const refusal = folderLinkRefusal(error);
  if (refusal?.sentence) return refusal.sentence;
  // Offline included. React Query is configured with networkMode "always" here
  // so a lost connection arrives as a real failure rather than a paused query
  // that spins for ever, and this is the sentence it lands on. Lifted verbatim
  // from the report refresh failure on the same screen: same device, same
  // failure, same words.
  if (!navigator.onLine) {
    return "Check your signal. Getting the folder link needs a connection.";
  }
  return "Could not get a link to the folder just now.";
}

/**
 * Which failure this row should explain: the live one, or the one being held.
 *
 * EXPORTED AND TESTED DIRECTLY, because the interesting half cannot be reached
 * through the component. The report key exists so a held failure cannot explain
 * report 7's problem on report 8's screen, and three separate attempts to drive
 * that through rendered state all failed to reach it: switching to a pending
 * report never renders the failure arm at all, and any report that HAS failed
 * has already overwritten the held value through the effect. Rather than keep a
 * condition nothing can execute, or delete a guard against a wrong claim about
 * the client's delivery, the rule is a function and the function is pinned.
 *
 * `held` is deliberately not cleared on success. See the effect that writes it.
 */
export function folderFailureToExplain({
  error,
  held,
  reportId,
}: {
  error: unknown;
  held: { reportId: number; error: unknown } | null;
  reportId: number;
}): unknown {
  // The live error always wins, so the held copy only speaks in the window where
  // a refetch has cleared it.
  if (error) return error;
  if (!held) return undefined;
  return held.reportId === reportId ? held.error : undefined;
}

export function DropboxDelivery({ report }: { report: Report }) {
  const queryClient = useQueryClient();
  const sync = report.dropbox_sync;
  // Generated rather than hardcoded. Two fixed ids in one document is invalid,
  // and this panel is one "show delivery per report" change away from being
  // rendered in a list.
  const headingId = useId();
  const reasonId = useId();
  const folderReasonId = useId();

  /**
   * The link to the folder this report was delivered into.
   *
   * A `useQuery` around the generated POST function rather than the generated
   * MUTATION hook, and every part of that is deliberate.
   *
   * The operation is a POST because it can create a shared link in the client's
   * Dropbox and the session cookie is `sameSite: "lax"`, so a GET would be
   * reachable from a cross-site navigation or a prefetch. But it is idempotent
   * and it answers a question rather than performing an action, so the client
   * wants caching and a Retry, which is a query's shape and not a mutation's.
   *
   * The generated mutation hook is also unusable here for a specific reason:
   * codegen emits no query-key helper for a POST, and the mutation key it does
   * emit is `["requestDropboxFolderLink"]` with NO report id, so one report's folder
   * would be shown for another's. The key below carries the id.
   *
   * FOUR OPTIONS, none of them decoration, because this app's QueryClient sets
   * only `retry` and nothing else:
   *
   * `networkMode: "always"` because React Query does not call a query function
   * at all when it believes the browser is offline. Without it there is no
   * request, so no error, so no Retry, and `isPending` stays true for ever: a
   * spinner that never stops, in a lift or a metal building, on the one panel
   * whose whole reason for existing is not lying about delivery.
   *
   * `retry: false` because the app default retries a 5xx three times, so a
   * failing lookup would be four Dropbox calls per mount against an account
   * whose rate limit the sweeper also spends. A retry storm here degrades
   * delivery of the client's documents, which is worse than a PM pressing Retry
   * once. Measured with a deliberately retrying client, because the test
   * harness's own global `retry: false` otherwise masks it.
   *
   * `refetchOnWindowFocus: false` bounds the same cost after the stale window
   * expires: a PM switching apps on a jobsite does it constantly, and this link
   * effectively never changes.
   *
   * `refetchOnReconnect: false` IS A NO-OP TODAY, and it is written down as one
   * rather than credited with a saving it does not make. Review raised the
   * reconnect refetch as an unbounded cost on a phone in a metal building, which
   * would be true of a normal query: measured against React Query, the default
   * refetches on an offline-to-online transition. It does not here, because
   * `networkMode: "always"` takes the query out of the online-gated path
   * entirely, so there is nothing to resume and the default already behaves as
   * false. Measured both ways: setting this to `true` produces the second
   * request, and deleting the line produces none.
   *
   * It stays because the behaviour is worth pinning and the pin is cheap: the
   * cost it WOULD have is real, a second POST that can create a sharing object
   * in the client's Dropbox against the quota the sweeper spends, plus a Retry
   * that goes busy and stops accepting presses under a thumb that never asked
   * for anything. What actually holds that today is the test, not this line. NO RENDERED TEST REACHES IT, and that is stated
   * rather than papered over with one that cannot fail. Inside `staleTime`
   * React Query will not refetch on focus anyway, and the component owns that
   * window, so a test cannot shorten it. An earlier version of this file had a
   * focus test that passed with the option deleted; it was removed rather than
   * kept as coverage it did not provide.
   *
   * `staleTime` matching the server's own cache, so returning to a report does
   * not ask again.
   *
   * `enabled` twice over: nothing was ever delivered, so there is no folder; or
   * delivery is switched off on this server, in which case the route would
   * answer `delivery_off` and this ROW would render nothing, so the request is
   * one nobody reads. (The panel itself still renders: telling a PM delivery is
   * switched off is the reason it exists.)
   */
  const linkEnabled = Boolean(sync?.synced_at) && sync?.state !== "off";

  /**
   * WHICH CONTROL IS FILLED, and it is at most one of them.
   *
   * The two controls in this panel were told apart by the word inside them and
   * nothing else: same width, same height, same border, same uppercase
   * treatment. A fill is the strongest difference two controls can have and it
   * survives direct sunlight where a 1px border does not, so one of them gets
   * it. WHICH one cannot be a constant, and the first attempt at this change
   * got that wrong in a way every measurement then missed.
   *
   * `linkEnabled` above turns on whenever a report was EVER delivered, because
   * `synced_at` records the last delivery rather than the current one. So this
   * row, and its Retry, also render on a panel whose header reads "Not
   * delivered" or "Keeps failing": the contractor is holding last week's
   * version, and the thing that mends that is Send again, not a link lookup.
   * Filling the Retry there puts the loudest control on screen on the smallest
   * problem, and the browser gate's own fixture is that state, so a fill that
   * was wrong in it would still have measured green.
   *
   * So the rule is about what is BROKEN rather than about which row this is:
   *
   *   delivered, only the lookup failed  -> the Retry is the fix, fill it
   *   not delivered and a push will help -> Send again is the fix, fill that
   *   not delivered and nothing helps yet -> neither, both stay outline
   *
   * They stay distinguishable in every arm, which is the requirement this whole
   * change exists for. An outline Retry never sits beside an ENABLED outline
   * Send again, because the only state that enables Send again is the state
   * that gives it the fill; everywhere else Send again is natively disabled and
   * carries the primitive's own dimming, which the Retry does not.
   *
   * ONLY HALF THE RULE IS HERE. The other flag needs the push mutation's own
   * state, which is declared much further down, so it is derived beside it.
   * Keeping this one here is deliberate: it depends on nothing but the report.
   */
  const lookupIsTheOnlyProblem = sync?.state === "synced";
  const folderLink = useQuery({
    queryKey: ["dropboxFolderLink", report.id],
    // `signal` is React Query's, forwarded so that leaving the report actually
    // cancels the request rather than letting it run to its own deadline. That
    // is also what fires the route's `close` handler, so the server stops
    // waiting on Dropbox at the same moment the PM stops caring.
    queryFn: async ({ signal }) => {
      const answer = await requestDropboxFolderLink(report.id, { signal });
      // CHECKED AT RUNTIME, because the generated types check nothing at
      // runtime. A 200 carrying `{}`, `[]` or `{ url: null }` would otherwise be
      // a success with `data.url` undefined, and React omits an `href` whose
      // value is undefined: the control renders, reads as the feature working,
      // and is neither a link nor reachable by keyboard. That is not
      // hypothetical, it is exactly what the browser gate caught when a fixture
      // arm was misplaced.
      if (!isDropboxUrl(answer?.url)) {
        throw new Error("the folder link response carried no usable address");
      }
      return answer;
    },
    enabled: linkEnabled,
    networkMode: "always",
    retry: false,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    staleTime: 10 * 60_000,
  });

  /**
   * Whether the failure row should be on screen, which is NOT `isError`.
   *
   * This query holds no data when it fails, and refetching a data-less query
   * resets it to `pending` with `error` cleared. So `isError` alone unmounts the
   * row that holds the Retry button the moment it is pressed, taking keyboard
   * focus to `body` with it: the recorded five-surface bug on this codebase.
   * `errorUpdateCount` is what survives the reset.
   *
   * Through the SHARED helper, not a second copy of the predicate. Four sibling
   * panels already import it and `query-retry.test.ts` pins its three cases; the
   * hand-rolled copy that used to live here was pinned by nothing, in the one
   * file where this predicate also decides a geometric invariant.
   */
  const linkFailed = folderLink.isError || isRetryingAfterFailure(folderLink);

  /**
   * THE FAILURE THIS ARM IS EXPLAINING, HELD rather than re-read.
   *
   * `folderLink.error` is CLEARED by the refetch, which is the same fact
   * `linkFailed` above exists for. Read straight through to
   * `folderLinkMessage`, that means the sentence changes the instant Retry is
   * pressed: measured, "Nothing has reached Dropbox for this jobsite yet."
   * became "Could not get a link to the folder just now." while the retry was
   * still in flight. Two things go wrong at once, both on the channel this row
   * now leans on. (A third used to be listed here, that the live region
   * announces a finished failure for an unfinished attempt. It described the
   * paragraph below, which is no longer a live region, and it does not carry
   * over to the announcement above: with the hold gone that region has no
   * reason to name and falls silent rather than announcing the wrong thing.) A reason-specific claim about the client's delivery
   * is swapped for a different one, on the panel whose whole purpose is not
   * lying about delivery. And the Retry's `aria-describedby` target, which is
   * what actually delivers the reason, starts describing a failure that did not
   * happen.
   *
   * IN STATE AND IN AN EFFECT, not written to a ref during render. React can
   * discard a completed render, and a ref written on the way past keeps the
   * value from a render that never committed; this project has that recorded.
   * Landing one render late costs nothing here, because the first render of this
   * arm still has the real `error` in hand and only the retry window reads the
   * held copy.
   *
   * KEYED BY REPORT, because the panel is re-rendered rather than remounted when
   * the report changes, so an unkeyed hold would explain report 7's failure on
   * report 8's screen. That is the ref-outliving-its-UI trap, also recorded.
   */
  const [heldFailure, setHeldFailure] = useState<{
    reportId: number;
    error: unknown;
  } | null>(null);
  useEffect(() => {
    if (!folderLink.error) return;
    setHeldFailure({ reportId: report.id, error: folderLink.error });
    // NO RELEASE ON SUCCESS, and that is measured rather than an omission.
    // `errorUpdateCount` never decreases, so the obvious worry is a query that
    // failed once explaining itself for ever. It cannot: once the query holds
    // data, `isPending` is false on every later refetch, so
    // `isRetryingAfterFailure` is false, `linkFailed` is false, and this arm is
    // never rendered again to read the held value. A release branch here would
    // be a branch nothing can execute, which this project treats as a smell
    // rather than as safety.
  }, [folderLink.error, report.id]);
  const folderFailure = folderFailureToExplain({
    error: folderLink.error,
    held: heldFailure,
    reportId: report.id,
  });

  /**
   * The sentence, resolved ONCE per failure rather than on every render.
   *
   * `folderLinkMessage` reads `navigator.onLine`, which is a mutable global. The
   * held failure above freezes the ERROR so this row cannot start explaining a
   * different one, and left this half unfrozen: a lookup that failed while the
   * phone was offline said "check your signal", and the moment signal returned,
   * any unrelated re-render (the report query refetches on reconnect) swapped it
   * for the generic sentence. That was invisible while this text was only read
   * at focus. Now that it also feeds a live region, it becomes an announcement
   * about a lookup that was never repeated, on a query that deliberately does
   * not refetch on reconnect.
   *
   * The failure object is a stable reference for as long as the failure stands,
   * so keying on it means the words change when the failure changes and at no
   * other time.
   */
  const folderFailureSentence = useMemo(
    () => folderLinkMessage(folderFailure),
    [folderFailure],
  );

  /**
   * WHAT A SCREEN READER IS TOLD ABOUT THIS ROW, which nothing told it before.
   *
   * The visible sentence below carries `aria-describedby` and is read AT FOCUS,
   * which is not an announcement. It also used to carry `aria-live`, and could
   * not deliver one: it is mounted already populated inside a subtree that
   * appears at the same moment, and `error-panel.tsx` records the measurement
   * that a region inserted already populated is announced inconsistently, iOS
   * VoiceOver commonly not at all. So the region here is permanently mounted
   * and starts EMPTY, the shape `report-detail.tsx` and `rename-project.tsx`
   * already use, and the visible sentence has stopped claiming to be a live
   * region so the same words are not announced twice.
   *
   * THE ARMS THAT MATTER MOST ARE THE ONES THAT OFFER NO RETRY, today
   * `folder_unknown` and `folder_missing`. With no control there is no
   * `aria-describedby` either, and until this region existed the reason that
   * folder cannot be shown reached a screen reader through NOTHING,
   * permanently, with no control to discover. Everywhere else this is the belt
   * to the description's braces; there it is the only channel. Phrased by the
   * property rather than by a list of names, because the list is
   * `FOLDER_LINK_REFUSALS` and it grows.
   *
   * `linkEnabled` IS THE FIRST BRANCH, not a decoration. This region sits
   * outside the row, so when delivery is switched off after a failure the
   * observer still holds the cached error and `linkFailed` stays true. Without
   * this clause the panel would announce a reason for a row that is not on
   * screen.
   *
   * `folderFailure !== undefined` IS WHAT MAKES A REMOUNT HONEST. `heldFailure`
   * is component state and dies with the unmount, while `errorUpdateCount`
   * survives in the query cache and this query holds no data when it fails. So
   * the first commit after returning to a report inside `gcTime` has
   * `linkFailed` true, `isFetching` true, and no reason at all. Announcing
   * there would both mount the region already populated, which announces
   * nothing, and claim a lookup somebody had asked for. The row's own behaviour
   * on that path is wrong in three further ways and is carded, not fixed here.
   *
   * "TRYING AGAIN" RATHER THAN "RETRYING", and the wording is doing a state
   * machine's job. This arm exists so that a second identical failure is a
   * CHANGE and therefore announced: without it the text is the same before and
   * after, and a PM who presses Retry on jobsite cellular hears nothing at all,
   * which is the exact defect `retry-button.tsx` exists to fix. But "retrying"
   * asserts that the PM acted, and this expression cannot know that. "Trying
   * again" is true whether the repeat lookup came from the Retry or from some
   * later caller refetching this key, so the sentence cannot become a lie.
   *
   * There are TWO predicates over this row, each written twice, and this is the
   * second copy of the cheaper one. The ROW predicate, `linkEnabled &&
   * linkFailed`, is here and in the markup. The RETRY predicate adds
   * `folderLinkRetryable` and lives in the markup and in `retryRendered` below.
   * This mirrors the row, so consolidating it would not go near the focus
   * expression whose bug shipped twice, and the drift it can cause is a
   * misplaced announcement rather than stolen focus. Carded rather than done
   * here, and the cost is smaller than an earlier version of this note
   * claimed.
   */
  const folderLinkAnnouncement = !linkEnabled
    ? ""
    : linkFailed && folderLink.isFetching && folderFailure !== undefined
      ? "Trying the jobsite folder link again."
      : linkFailed && !folderLink.isFetching
        ? `Jobsite folder link: ${folderFailureSentence}`
        : "";

  /**
   * WHERE THE FOCUS GOES WHEN THE RETRY WORKS, which is not the same question as
   * where it goes when the Retry is PRESSED.
   *
   * The press is already handled: `linkFailed` above keeps this arm mounted
   * through the refetch, so the button under the finger survives. The SUCCESS
   * is the case that was missing. `isSuccess` turns `linkFailed` off, the whole
   * arm unmounts with the focused Retry inside it, and the link renders in its
   * place with nothing sending focus there. Measured before writing this:
   * `document.activeElement` came back as `body`. That is the focus-loss class
   * PR #81 shipped twice on this codebase, and `RetryButton`'s own header says
   * in as many words that landing focus after the unmount is the call site's
   * job, because only the call site knows the successor.
   *
   * The successor here is the folder link, and it is the ideal one: same box,
   * same 44px, and it is the thing the PM was reaching for in the first place.
   * Moving focus to it is also the whole announcement, so the region above
   * deliberately EMPTIES on success rather than adding a second announcement
   * behind the focus move: a screen reader reads the newly focused control,
   * whose accessible name already says the folder link is here.
   *
   * `onFocus`/`onBlur` rather than `onClick`, copied from `report-detail.tsx`
   * for the reason stated there: a keyboard user can arrive on this control by
   * tabbing and never press it, and React fires no blur on unmount, so the flag
   * is still true at the moment the arm disappears from under it.
   */
  const folderLinkRef = useRef<HTMLAnchorElement>(null);
  /**
   * THE OTHER SUCCESSOR, for the retry that ends without a link.
   *
   * A repeat lookup can answer with a refusal that carries no Retry of its
   * own, which is reachable with nothing odd happening: the first attempt
   * times out or 502s, the second says the jobsite folder is gone. The arm
   * stays, the button under the finger does not, and the anchor the effect was
   * written for is not on the page in this state, so `focus()` on a null ref
   * was a no-op and `document.activeElement` came back as `body`.
   *
   * The paragraph is the right successor because it is what replaced the
   * button and it carries the sentence saying why the button went away. It
   * takes `tabIndex={-1}` to be focusable at all, which is programmatic focus
   * only: it stays out of the tab order.
   *
   * A screen reader may then hear the sentence twice, once from the region
   * above and once from the newly focused paragraph, and that trade is
   * deliberate. The alternative is every keyboard user losing their place on a
   * panel that took their focus and gave it to nothing.
   */
  const folderReasonRef = useRef<HTMLParagraphElement>(null);
  const retryHadFocus = useRef(false);
  /**
   * Whether the Retry is on screen AT ALL, mirroring the conditions the markup
   * below uses, and NOT just `linkFailed`.
   *
   * `linkFailed` is one of four ways that button leaves the page. The others are
   * delivery being switched off under it, `synced_at` clearing, and the two early
   * returns for a missing or unknown sync state, and on every one of those
   * `linkFailed` is still TRUE. Keying the effect on it alone means the flag is
   * never consumed on those paths: focus drops to `body` with nothing restoring
   * it, and the flag stays set until some later, unrelated success fires the
   * effect and yanks the caret out of whatever the PM is typing by then. That is
   * the ref-outliving-its-UI trap, which this project has recorded and which the
   * comment below used to claim to be guarding while guarding one exit of four.
   *
   * The cost is that this expression has to keep agreeing with the markup. It is
   * the lesser of the two evils: a mismatch here loses a focus move, where the
   * flag leak silently steals focus later.
   */
  const retryRendered = Boolean(
    sync &&
    PRESENTATION[sync.state] &&
    linkEnabled &&
    linkFailed &&
    folderLinkRetryable(folderFailure),
  );
  useEffect(() => {
    if (retryRendered) return;
    if (!retryHadFocus.current) return;
    // Consumed on every path where the control is gone, not only the one this
    // was written for. `focus()` on a null ref is a no-op, so the paths with no
    // successor cost nothing and still clear the flag.
    retryHadFocus.current = false;
    // THE LINK FIRST, because when it is there it is the thing the PM was
    // reaching for. The reason paragraph is the successor on the paths that
    // end without one, and the paths with neither still cost nothing: `focus()`
    // on a null ref is a no-op and the flag is already cleared.
    (folderLinkRef.current ?? folderReasonRef.current)?.focus();
    // BOTH DEPENDENCIES, and the second is what makes the guard above
    // falsifiable rather than decorative. Keyed on `retryRendered` alone the
    // effect fires once at mount, while the query is still pending and there is
    // no anchor to focus, and never again on a lookup that simply succeeds:
    // deleting the had-focus guard then measured GREEN across the whole file,
    // because nothing ever reached the line it protects. With `isSuccess` here
    // the effect also runs on the plain success path, where the guard is the
    // only thing stopping this panel pulling the caret out of whatever the PM
    // was typing in.
  }, [retryRendered, folderLink.isSuccess]);

  const push = useRequestDropboxPush({
    mutation: {
      onSuccess: () => {
        // Refetch rather than write the response into the cache. The endpoint
        // answers with the sync state alone, so patching it in would leave
        // every other field of the report untouched and correct by luck; a
        // refetch is one request on a control nobody presses in a loop.
        void queryClient.invalidateQueries({
          queryKey: getGetReportQueryKey(report.id),
        });
      },
    },
  });

  /**
   * The other half of the fill rule, derived here because it needs the push
   * mutation above and not merely the report.
   *
   * MUTUALLY EXCLUSIVE BY CONSTRUCTION, not by trusting the server. The two
   * flags were independent, so a payload carrying `synced` together with a
   * truthy `can_push` would have filled BOTH controls and left the panel with
   * two equally loud commands. Today's server only sets `can_push` on `stuck`,
   * but this bundle validates none of that and its own neighbouring comments
   * say a newer server is expected; a rule that holds only while a remote
   * service behaves is not a rule. Leading with the negation makes the
   * both-filled state unrepresentable.
   *
   * THE FILL FOLLOWS THE AFFORDANCE, and an earlier version of this line got
   * that wrong in a way worth recording. It also excluded `push.isSuccess`, to
   * avoid promoting the control in the window between a push landing and the
   * report refetch that corrects `can_push`. But a mutation's success flag is a
   * LATCH: React Query never clears it and nothing here calls `reset`, so that
   * turned the fill off for the life of the component instance. This panel is
   * re-rendered rather than remounted when the report changes, which the held
   * failure above depends on, so pushing one report and then opening a cached
   * `stuck` one left the second report's Send again ENABLED AND UNFILLED,
   * sitting beside an outline Retry: the exact pair this change exists to
   * separate.
   *
   * So the rule is simply that the fill agrees with what is pressable. Filled
   * means "this is the thing to press"; a control that cannot be pressed right
   * now is never filled, and the invariant above is then provable rather than
   * hopeful. If Send again is enabled it carries the fill, unless the lookup is
   * the only problem, in which case the Retry has it.
   *
   * That leaves the moment after a push lands and before the refetch, where the
   * prop still says the push is available. The control is genuinely pressable
   * there, because the same stale prop drives `disabled`; the fill states that
   * honestly rather than disagreeing with the affordance beside it. The stale
   * window itself is older than this change, and the browser check records it.
   */
  const pushIsTheFix =
    !lookupIsTheOnlyProblem && Boolean(sync?.can_push) && !push.isPending;

  // Absent on a server that predates this field rather than meaning anything.
  // Rendering a panel that says nothing is worse than rendering none.
  if (!sync) return null;

  // An unknown state means a newer server than this bundle, not a broken
  // report. A deployed bundle outlives the server it talks to, and enum values
  // are additive everywhere else in this spec, so indexing straight into the
  // table and destructuring would throw on the next state anyone adds and take
  // the whole report page with it.
  const presentation = PRESENTATION[sync.state];
  if (!presentation) return null;
  const { label, detail, Icon, tone } = presentation;

  // Defaulted rather than asserted. The field is required in the contract, so
  // the server always sends it, but a bundle can outlive its server here and a
  // missing array must read as "nothing abandoned" rather than throw on
  // `.length` and take the report page down.
  const abandoned = report.abandoned_copies ?? [];

  return (
    <section
      className="bg-secondary/30 border border-border p-4 font-mono text-sm space-y-3"
      aria-labelledby={headingId}
    >
      <h2 id={headingId} className="text-muted-foreground uppercase text-xs">
        Delivery to Dropbox
      </h2>

      <p className={`flex items-center font-bold ${tone}`}>
        <Icon className="w-4 h-4 mr-2 shrink-0" aria-hidden="true" />
        {label}
      </p>

      {/* Not aria-live. This is the state on load, not an announcement. The
          live regions below carry what CHANGES: the folder-link lookup, which
          moves on its own and has no control at all in one of its arms, and the
          outcome of Send again, which waits on a press. */}
      <p className="text-muted-foreground font-normal leading-relaxed">
        {detail(sync, abandoned.length)}
      </p>

      {sync.synced_at && sync.state !== "synced" && (
        <p className="text-muted-foreground font-normal text-xs">
          Last delivered {format(new Date(sync.synced_at), "PPP 'at' p")}
        </p>
      )}

      {/* FILES THIS REPORT LEFT BEHIND, and the heading says what to do rather
          than what happened.
          
          "Left in a previous jobsite's folder" is a fact nobody can act on. The
          only resolution is a person deleting the file in Dropbox, so the block
          names the full path and says so. A panel that reports a problem with
          no next step is operational debt wearing transparency's clothes.
          
          Rendered for every state, not only `pending`. A report can be moved,
          redelivered and edited again, so the abandoned copy outlives the
          state that created it and the list must not vanish when the report
          reaches `synced`. */}
      {abandoned.length > 0 && (
        <div className="space-y-1 border-t border-border pt-3">
          <p className="text-muted-foreground uppercase text-xs">
            {abandoned.length === 1
              ? "1 copy left in another jobsite's folder"
              : `${abandoned.length} copies left in other jobsites' folders`}
          </p>
          <p className="text-muted-foreground font-normal text-xs leading-relaxed">
            This report was re-filed after Dropbox already had it. The older
            copy is still where it was sent. This app cannot remove it; you can,
            from Dropbox.
          </p>
          {/* `break-all`, not `break-words`. These are slug paths with no
              spaces, so word-boundary wrapping finds nowhere to break and the
              PAGE scrolls sideways on a 390px screen instead of the path
              wrapping inside its own block. */}
          <ul className="space-y-1">
            {abandoned.map((copy) => (
              <li
                key={copy.path}
                className="text-muted-foreground font-normal text-xs"
              >
                {/* `translate="no"`, the same treatment layout.tsx gives the
                    company name, and here it is load-bearing rather than
                    cosmetic: this is a literal path a person retypes or
                    searches for in Dropbox, and a browser that machine
                    translates the page would hand them one that finds
                    nothing. `break-all` and not `break-words` because a slug
                    path has no spaces, so word-boundary wrapping finds
                    nowhere to break and the PAGE scrolls sideways instead.
                    The browser gate measures that. */}
                <span className="break-all" translate="no">
                  {copy.path}
                </span>
                <span className="block">
                  Sent {format(new Date(copy.delivered_at), "PPP 'at' p")}, left
                  behind{" "}
                  {formatDistanceToNow(new Date(copy.abandoned_at), {
                    addSuffix: true,
                  })}
                </span>
              </li>
            ))}
          </ul>
        </div>
      )}

      {/* WHERE THE REPORT ACTUALLY IS, and it sits HERE rather than at the
          bottom of the panel.
          
          A PM's questions on this panel, in order: does the contractor have
          this, can I see what they have, can I make it go again. The link is the
          second, so it belongs beside the delivery lines above it and ahead of
          the recovery control below, which is disabled in six of the seven states
          anyway. Appended at the end it would be the seventh block in a panel
          that stacks under the summary on a phone.

          THE HEIGHT CLAIM, stated precisely, because an earlier version of
          this comment said "fixed height in every state" and that was false.
          `min-h-11` is a MINIMUM. The resolving and resolved arms are both a
          single 44px row, so the transition a PM actually sees on a good
          connection does not move anything. The FAILURE arm is taller, a
          sentence plus a Retry control, and it does push the Send again button
          down. Measured on the deployed build at 390x844: 24px, with the
          one-line message.

          THE SHIFT IS NOT THE DEFECT, AND CHASING IT IS THE TRAP. What was
          shipped put the Retry control at the BOTTOM of this arm, which landed
          it across the box Send again had just vacated, so a thumb already
          travelling toward Send again pressed Retry. Holding Send again still
          instead is the fix that cannot be made to hold: the arm's height is
          a wrapped sentence, so any reserved number is right at one width and
          one string and wrong at the next, and the longest of these messages
          already wraps to two lines at 390px. A reserve also spends that space
          on every successful lookup, which is the common path.

          So the invariant this file keeps is the one that matters to a thumb:
          NOTHING THAT RESPONDS TO A PRESS SITS AT THE BOTTOM OF THIS ARM. Retry
          takes the top, exactly where the resolved link was, which is the
          position a thumb reaching for the link expects a control in. Everything
          below it is inert text, however it wraps, so the worst outcome of a
          mis-timed tap is that nothing happens, on a layout that has by then
          finished moving. That holds at any width, in any locale, and for any
          message this row grows later, none of which is true of a reserved
          height.

          THE POSITION WAS ONLY EVER HALF OF IT. Retry sat exactly where the
          resolved link sat and was still, in the failed arm, indistinguishable
          from the Send again bar below: same width, same height, same border,
          same uppercase treatment, and no glyph on this side where the resolved
          arm has one. Position stopped the mis-tap; appearance still invited
          it. That is fixed on the control itself, by filling it, and the
          reasoning is at the call site.

          THE BOUND, because the stronger claim is false and was written here
          first. This is a guarantee about THIS ARM's own growth, which is the
          reflow the defect came from, and not about absolute position. Measured
          at 390px: Retry ends 12px above the box Send again held, so anything
          ELSE in the panel that grows by more than that carries Retry into it,
          and the panel has such a thing. A delivery state changing under a
          failed lookup swaps a two-line status sentence for a three-line one
          and mounts the "Last delivered" row that the delivered state
          suppresses. Ordering inside one arm cannot answer that, and neither can
          a reserve; what would is not letting the panel reflow under a thumb at
          all, which is a different and larger question than this row.

          The browser gate measures it in the FAILED state rather than only the
          resolving and resolved ones, which is what the shipped version left
          unmeasured and is why this reached production. */}
      {/* PERMANENTLY MOUNTED, OUTSIDE THE ROW, AND BEFORE IT. All three are
          decisions.

          Mounted and outside, because it has to exist before the news does: a
          live region inserted along with its first message is frequently not
          announced, the reader having nothing to compare against. The row it
          reports on is conditional, so the region cannot live inside it.

          It costs no layout, and the reason is `sr-only` being
          `position:absolute` rather than merely being outside the row. An
          in-flow element outside the row would still land in the panel's flow
          and move Send again, which is the accounting the browser gate's growth
          assertion measures and the geometry the other half of this change
          owns.

          BEFORE the row rather than after, so that for anyone reading the panel
          linearly the lead-in introduces the reason instead of echoing one they
          have already met. The sentence is deliberately duplicated between here
          and the visible paragraph, which is the accepted cost of announcing it
          at all, and the tests pin that there are exactly two of it so it
          cannot silently drift to one or three.

          `data-live` NAMES it. A bare `[aria-live]` selector on the page this
          panel renders in matches SEVERAL elements and throws, which reads as
          "not measured" rather than as a failure: the page carries
          `finding-deleted` and `report-refreshed`, the findings filter count,
          the jobsite rename announcement from the sidebar, this panel's own
          unnamed push outcome below, and now this. No count is written here,
          because the next region added would make it stale. */}
      <p data-live="dropbox-folder-link" aria-live="polite" className="sr-only">
        {folderLinkAnnouncement}
      </p>

      {linkEnabled && (
        <div className="min-h-11 flex items-center">
          {folderLink.isPending && !linkFailed && (
            /* No control at all yet, and NOT a disabled one. There is nothing
               to disable: the link does not exist until the answer arrives, and
               a disabled control tells a PM the feature is unavailable to them,
               which is a different and wrong claim. An anchor also takes no
               `disabled` attribute, so the alternative is swapping the element
               under the finger. */
            <p className="text-muted-foreground font-normal text-xs">
              Looking up the folder…
            </p>
          )}

          {folderLink.isSuccess && (
            /* `Button asChild` wrapping a real anchor, never a hand-written
               <a>. buttonVariants() carries hover-elevate, active-elevate-2,
               the focus ring, touch-manipulation and the icon sizing in its base
               string, and a bare anchor silently gets none of them. The press
               tint matters most here: :hover never fires on a phone, so it is
               the only confirmation a tap registered, on the one control in this
               panel that leaves the page. Two checks now cover it, and neither
               existed before this row: a unit assertion that the className
               carries what buttonVariants() emits, and a browser-gate assertion
               on role="link". Everything ELSE in the repo is still blind to it,
               which is why they had to be written: interaction-feedback.test.ts
               and the gate's feedback section both measure a synthetic harness
               of <button> elements, and the gate's Dropbox check queries
               role="button". */
            <Button
              asChild
              variant="outline"
              className="w-full min-h-11 touch-manipulation rounded-none font-bold uppercase tracking-widest"
            >
              <a
                ref={folderLinkRef}
                href={folderLink.data.url}
                target="_blank"
                rel="noopener noreferrer"
              >
                <ExternalLink className="w-4 h-4 mr-2" aria-hidden="true" />
                Open the jobsite folder
              </a>
            </Button>
          )}

          {linkFailed && (
            <div className="w-full space-y-2">
              {/* THE CONTROL FIRST, AND THE SENTENCE UNDER IT.
                  DOM order and visual order AGREE here, which is worth saying
                  plainly because the obvious reading of this markup is that
                  they do not: Retry is both the first child and the topmost
                  box. What IS inverted is only the SEMANTIC order, a control
                  announced before its explanation, and `aria-describedby`
                  closes that at the control while the sentence stays one node
                  away for anyone reading the panel linearly. A keyboard user
                  gains outright: before this, tabbing reached a Retry with no
                  attached reason at all and skipped the text entirely.

                  DO NOT "RESTORE" THE ORDER. The reason is geometry rather than
                  taste: this arm is the only one taller than the row, so
                  whatever sits at its top inherits the position the resolved
                  arm's link had, and whatever sits at its bottom is what a
                  thumb already travelling toward Send again arrives at. A
                  control at the bottom is a control under a thumb aimed at a
                  different one. Inert text there costs a PM one tap that does
                  nothing, on a layout that has by then stopped moving. Putting
                  the paragraph back first re-ships the defect, and the browser
                  gate is what says so.

                  The `aria-describedby` reference cannot dangle: the paragraph
                  renders whenever this arm does, and the button is the
                  conditional half. It is also the pattern the push control below
                  uses, with one difference that matters and is written down
                  there: that control is natively `disabled`, so its own
                  description is unreachable by focus.

                  MUTED, never destructive, and that is about the COLOUR rather
                  than the prominence. In direct sunlight, red under a green
                  Delivered check reads at a glance as delivery being broken,
                  and a link lookup failing is not a stop. The control above is
                  filled and therefore the loudest thing in this arm, which is a
                  different claim and the correct one: the report IS delivered,
                  so the only thing broken here is the link, and the only
                  control that mends it should lead.

                  It also says nothing about delivery, deliberately: any mention
                  of Dropbox having or not having the report would contradict the
                  status line three rows above. */}
              {folderLinkRetryable(folderFailure) && (
                <RetryButton
                  // FILLED, AND THAT IS THE WHOLE DIFFERENTIATOR. Send again
                  // below is a full-width outline bar with the same height, the
                  // same border and the same uppercase treatment, and in the
                  // failure arm this control had no glyph either, so the two
                  // differed by the word inside them and nothing else. Read
                  // one-handed, in sunlight, sometimes gloved, a 1px border is
                  // the weakest signal a control has; a fill is the strongest.
                  //
                  // NOT NARROWER, which was the other option and was measured
                  // out. `size="sm"` on the mono face gives a resting `Retry`
                  // of about 62px and an in-flight `Retrying…` of about 123px,
                  // because the base string's `[&_svg]:size-4` outranks the
                  // spinner's own `w-3` and both `gap-2` and `mr-2` apply. A
                  // content-width control therefore DOUBLES under the finger
                  // that just pressed it, and pinning it needs either a magic
                  // number or a width-reservation slot on the shared control.
                  // Full width has no such state.
                  //
                  // AND IT IS THE RIGHT HIERARCHY, which the narrow version had
                  // backwards. In this arm the report IS delivered and only the
                  // link lookup failed, so this is the only control on screen
                  // that fixes anything, while Send again would re-queue a
                  // delivery the client already has.
                  //
                  // `variant` is passed because `RetryButton` requires it and
                  // supplies no default, precisely so a shared component cannot
                  // silently re-decide a measured choice. The filled variant
                  // paints its own ground, so its label does not depend on the
                  // colour of the panel around it; `report-detail.tsx` records
                  // the same reasoning with the numbers behind it, and the
                  // browser gate measures the contrast of whichever variant is
                  // on screen.
                  //
                  // Filled ONLY where the lookup is the one broken thing. The
                  // reasoning, and the state that makes a constant wrong, sit
                  // where the flag is derived.
                  variant={lookupIsTheOnlyProblem ? "default" : "outline"}
                  // IDENTICAL TO SEND AGAIN IN EVERY OTHER RESPECT, on purpose,
                  // so the fill is the only difference between them and reads
                  // as rank rather than as two unrelated controls. An earlier
                  // version carried `size="sm"` and `text-xs` without the
                  // weight or the tracking, which made the control being
                  // PROMOTED the smaller and lighter of the two: every
                  // typographic signal ran opposite to the fill. That size prop
                  // was also inert here, since `w-full`, `min-h-11` and
                  // `rounded-none` cancel everything it sets except the type
                  // scale.
                  //
                  // `rounded-none` because the shared base string is
                  // `rounded-md` at EVERY size and this is a square page, which
                  // is why Send again carries it too at the default size.
                  // `min-h-11` and `touch-manipulation` for the reason every
                  // other call site on this page carries them: components/ui is
                  // a vendored fork and these lines are what holds the floor
                  // the day someone re-vendors it.
                  className="w-full min-h-11 rounded-none touch-manipulation font-bold uppercase tracking-widest"
                  // A HANDLE OF ITS OWN, for the gate. It measures this label's
                  // contrast against its own fill, and its helper takes a CSS
                  // selector rather than a role. Looking it up by name page-wide
                  // is what this file already records as unsafe: a second Retry
                  // on the same page threw a strict-mode violation once, and a
                  // throw reads as "not measured" rather than as a failure.
                  // `RetryButton` bakes in no shared attribute on purpose, so it
                  // arrives through the rest props.
                  data-dropbox-folder-retry=""
                  isRetrying={folderLink.isFetching}
                  label="Retry"
                  onRetry={() => void folderLink.refetch()}
                  aria-describedby={folderReasonId}
                  onFocus={() => {
                    retryHadFocus.current = true;
                  }}
                  onBlur={() => {
                    retryHadFocus.current = false;
                  }}
                />
              )}
              {/* NOT A LIVE REGION ANY MORE, and that is the fix rather than a
                  removal. This paragraph carried `aria-live="polite"` and could
                  never deliver on it: it is mounted ALREADY POPULATED inside a
                  subtree that appears at the same moment, and `error-panel.tsx`
                  records the measurement that a region inserted already
                  populated is announced inconsistently, iOS VoiceOver commonly
                  not at all.

                  The announcement now comes from the permanently mounted region
                  at the top of this panel, which is the shape that works. Two
                  polite regions carrying the same sentence would be announced
                  twice by any reader that handles either, so this one keeps the
                  job it was actually doing: it is the `aria-describedby` target
                  above, read at focus, which is a description and not an
                  announcement.

                  `data-folder-reason` because the sentence now appears twice in
                  the document, here and in that region, so every selector that
                  used to find it by its words matches two elements. In the
                  browser gate that throws a strict-mode violation which its own
                  `.catch(() => null)` converts into "not found", so the gate
                  would stop waiting for this arm to paint and go on to measure
                  a row that may still be resolving. The handle is what keeps
                  both instruments pointed at the visible half. */}
              <p
                ref={folderReasonRef}
                id={folderReasonId}
                data-folder-reason=""
                // Programmatic focus only, never in the tab order. See
                // `folderReasonRef` for the state that lands focus here.
                //
                // `focus-visible:` for the ring, MEASURED rather than assumed,
                // because the assumption ran the other way and was wrong. In
                // Chromium 151, `focus()` on this paragraph after the Retry was
                // activated by keyboard matches `:focus-visible`; after a click
                // or a tap it does not, and neither does a stray tap on the
                // paragraph itself. So `focus:` would paint a 2px ring under
                // the thumb of a PM who touched the sentence, on the phone this
                // product is used on, while `focus-visible:` paints for exactly
                // the keyboard user the ring exists for. `rename-project.tsx`
                // uses `focus:` on its own refusal line and predates this
                // measurement.
                tabIndex={-1}
                className="text-muted-foreground font-normal text-xs focus:outline-none focus-visible:ring-2 focus-visible:ring-primary"
              >
                {folderFailureSentence}
              </p>
            </div>
          )}
        </div>
      )}

      {/* Rendered in every state, disabled where it does not apply, because a
          control that appears and disappears with the state teaches a PM the
          feature is missing rather than unavailable. The reason is always
          visible next to it: this repo's own rules call out an unexplained
          disabled control by name. */}
      <div className="space-y-2">
        <Button
          type="button"
          // FILLED WHEN IT IS THE FIX, outline otherwise, which is the same rule
          // the folder-link Retry above follows and the reason neither is a
          // constant. This control is pressable in exactly one delivery state,
          // and that state is the one where the contractor does not have the
          // report: there, this is the thing that mends it and it should be the
          // loudest control in the panel. Everywhere else it is natively
          // disabled, and filling a control nobody can press would be the
          // louder version of a lie.
          variant={pushIsTheFix ? "default" : "outline"}
          // min-h-11 is redundant against the primitive, which carries it on
          // every size, and it is here for the reason the other ~35 call sites
          // on this page carry it: components/ui is a vendored fork, and these
          // lines are what holds the floor the day someone re-vendors it.
          className="w-full min-h-11 touch-manipulation rounded-none font-bold uppercase tracking-widest"
          disabled={!sync.can_push || push.isPending}
          // Associated with the sentence underneath, so the reason travels with
          // the control rather than only sitting near it.
          //
          // `disabled` and not `aria-disabled`, deliberately. The usual argument
          // for aria-disabled is that a disabled control leaves the tab order
          // and cannot be discovered; here the reason is adjacent static text
          // that a screen reader reaches while reading the panel, and the device
          // this runs on is a phone in a gloved hand. A focusable button that
          // accepts a tap and does nothing is the worse failure of the two.
          //
          // THE RULE, because this panel now holds one control of each kind and
          // the next one will be copied from whichever is nearer. A control that
          // is unavailable BEFORE the user arrives takes `disabled`: there is no
          // focus to lose. A control that becomes unavailable WHILE it holds
          // focus takes `aria-disabled` plus a press guard, which is the Retry
          // above. The cost of `disabled` is that it makes this button's own
          // `aria-describedby` unreachable by focus, so the adjacent-text
          // argument in the paragraph above is load-bearing here rather than
          // belt-and-braces.
          // Gated on the SAME condition the paragraph is, or the reference
          // dangles for the duration of the request: the reason unmounts while
          // the push is in flight and the attribute would still point at it.
          aria-describedby={
            sync.push_unavailable_reason && !push.isPending
              ? reasonId
              : undefined
          }
          onClick={() => push.mutate({ reportId: report.id })}
          // A HANDLE OF ITS OWN, for the browser gate. That gate has to identify
          // this control in order to EXCLUDE it from a sweep of everything that
          // overlaps the box it used to hold, and it was doing so by matching
          // the label text. The label is not stable: it reads "Sending…" while a
          // push is in flight, and any rewording drops the match, at which point
          // the button is reported as an intruder over its own box and the gate
          // fails on a non-defect. Same reasoning as the stale-refresh Retry's
          // own attribute, and it stays on THIS control alone: a selector that
          // matches two elements throws there, which reads as "not measured"
          // rather than as a failure.
          data-dropbox-push=""
        >
          {push.isPending ? (
            <>
              {/* motion-reduce, because a spinner is exactly the kind of
                  continuous motion the preference exists for. The label beside
                  it still says the request is in flight, so nothing is lost. */}
              <RefreshCw
                className="w-4 h-4 mr-2 animate-spin motion-reduce:animate-none"
                aria-hidden="true"
              />
              Sending…
            </>
          ) : (
            "Send again"
          )}
        </Button>

        {sync.push_unavailable_reason && !push.isPending && (
          <p
            id={reasonId}
            className="text-muted-foreground font-normal text-xs"
          >
            {sync.push_unavailable_reason}
          </p>
        )}

        {/* The outcome, for everyone. A sighted PM sees the panel above change
            state on refetch; without this a screen reader user gets a button
            that goes quiet and no way to tell whether it worked. */}
        <p aria-live="polite" className="text-xs font-normal">
          {push.isError && (
            <span className="text-destructive">
              That did not go through. Nothing was sent, and you can try again.
            </span>
          )}
          {push.isSuccess && (
            <span className="text-muted-foreground">
              {/* Read off what the server ACTUALLY returned, not off the fact
                  that the request succeeded. The endpoint answers with the row
                  as it now stands, and between a PM pressing this and the write
                  landing the sweeper can have delivered the report or delivery
                  can have been switched off. Announcing a fixed "queued" would
                  be this panel's own version of the failure it exists to
                  prevent: a sentence about the client's deliverable that is not
                  a reading of anything. */}
              {/* Guarded the same way the presentation table is, and for the
                  same reason: a newer server can report a state this bundle has
                  never heard of, and an undefined here would announce nothing
                  at all to a screen reader waiting on the outcome. */}
              {ACCEPTED_MESSAGE[push.data.state] ??
                "Recorded. The panel above shows where it stands."}
            </span>
          )}
        </p>
      </div>
    </section>
  );
}
