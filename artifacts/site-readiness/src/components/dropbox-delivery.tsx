import { useId } from "react";
import { useQueryClient } from "@tanstack/react-query";
import {
  useRequestDropboxPush,
  getGetReportQueryKey,
} from "@workspace/api-client-react";
import type { DropboxSync, Report } from "@workspace/api-client-react";
import { Button } from "@/components/ui/button";
import { AlertTriangle, Check, Clock, CloudOff, RefreshCw } from "lucide-react";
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
  detail: (sync: DropboxSync) => string;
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
    detail: (sync) =>
      sync.has_stale_copy
        ? "Dropbox still has the previous version. This one is queued to be sent."
        : "Queued to be sent to Dropbox.",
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
  pending: "Queued. It will be sent on the next pass.",
  excluded: "Recorded, but this report is older than the delivery cutoff.",
  retrying: "Queued. It will be tried again shortly.",
  // Reachable: the sweeper can deliver the report between the press and the
  // write. Saying "queued" here would be wrong in the direction that matters
  // least, and still wrong.
  synced: "Already delivered. Dropbox has this version.",
  // Reachable too: delivery can be switched off in the same window.
  off: "Recorded, but automatic delivery is switched off, so nothing will send it.",
  stuck: "Recorded. This report is still not being retried automatically.",
};

export function DropboxDelivery({ report }: { report: Report }) {
  const queryClient = useQueryClient();
  const sync = report.dropbox_sync;
  // Generated rather than hardcoded. Two fixed ids in one document is invalid,
  // and this panel is one "show delivery per report" change away from being
  // rendered in a list.
  const headingId = useId();
  const reasonId = useId();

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

      {/* Not aria-live. This is the state on load, not an announcement; the
          live region below is only for what changes when the button is used. */}
      <p className="text-muted-foreground font-normal leading-relaxed">
        {detail(sync)}
      </p>

      {sync.synced_at && sync.state !== "synced" && (
        <p className="text-muted-foreground font-normal text-xs">
          Last delivered {format(new Date(sync.synced_at), "PPP 'at' p")}
        </p>
      )}

      {/* Rendered in every state, disabled where it does not apply, because a
          control that appears and disappears with the state teaches a PM the
          feature is missing rather than unavailable. The reason is always
          visible next to it: this repo's own rules call out an unexplained
          disabled control by name. */}
      <div className="space-y-2">
        <Button
          type="button"
          variant="outline"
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
          // Gated on the SAME condition the paragraph is, or the reference
          // dangles for the duration of the request: the reason unmounts while
          // the push is in flight and the attribute would still point at it.
          aria-describedby={
            sync.push_unavailable_reason && !push.isPending
              ? reasonId
              : undefined
          }
          onClick={() => push.mutate({ reportId: report.id })}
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
              Sending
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
