import { useCallback, useEffect, useRef, useState } from "react";
import { useRoute, Link } from "wouter";
import { Layout } from "@/components/layout";
import { OwnWriteProvider } from "@/lib/own-write";
import { Button } from "@/components/ui/button";
import { ErrorPanel } from "@/components/error-panel";
import { RetryButton } from "@/components/retry-button";
import { isSettledClientError } from "@/lib/query-retry";
import { cn } from "@/lib/utils";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import {
  useGetReport,
  getGetReportQueryKey,
  type Finding,
  type FindingStatus,
} from "@workspace/api-client-react";
import {
  Loader2,
  Download,
  ArrowLeft,
  Clock,
  MapPin,
  Calendar,
  HardHat,
  ClipboardList,
  CalendarDays,
  FileText,
  CheckSquare,
  Wrench,
  User,
  History,
} from "lucide-react";
import { StatusBadge } from "@/components/status-badge";
import { FramePicker, RestoreOriginalFrame } from "@/components/frame-picker";
import { RotateScreenshot } from "@/components/rotate-screenshot";
import { DropboxDelivery } from "@/components/dropbox-delivery";
import { DeleteReportSection } from "@/components/delete-report";
import { RenameProjectSection } from "@/components/rename-project";
import { MoveReportSection } from "@/components/move-report";
import {
  ActionItemsEditor,
  AddFindingSection,
  FindingEditor,
  ReportDetailsEditor,
  SummaryEditor,
} from "@/components/report-editors";
import type { FindingDraft } from "@/lib/report-editing";
import { format } from "date-fns";
import { formatCalendarDay } from "@/lib/calendar-day";

/**
 * The day a finding entered the report. Card 86bb8wxbu.
 *
 * A component rather than inline JSX so `formatCalendarDay` is called ONCE.
 * Inline it was called twice per finding per render, once as the guard and
 * once for the text, which is not a performance problem at eleven findings but
 * is the shape where a later edit changes one and not the other and the guard
 * silently stops matching what is rendered.
 *
 * `<time dateTime>` because this is a machine-readable date and the raw value
 * is guaranteed `YYYY-MM-DD` by the API contract. It changes nothing for a
 * screen reader (`<time>` is not announced specially); the win is semantic.
 *
 * The word "Added" is load bearing rather than decoration. This card already
 * shows "00:42", a position in the walkthrough video, and two bare numbers
 * beside each other is how a reader takes a timestamp for a time of day. The
 * icon reinforces it: CalendarDays here against Clock on the timestamp.
 *
 * Renders nothing when the day is unusable. `added_on` is required and
 * non-null in the contract, so that branch only fires if the contract broke,
 * and a PM on a jobsite cannot act on "the server sent a malformed date". The
 * finding itself still reads fine, and the neighbouring trade chip is
 * legitimately optional, so an absent chip reads as absent metadata rather
 * than as breakage. (The repo rule that absent states need visible reasons is
 * about disabled interactive affordances; these chips are not interactive.)
 */
function AddedOnChip({ added_on }: { added_on: string }) {
  const addedOn = formatCalendarDay(added_on);
  if (!addedOn) return null;
  return (
    <div className="flex items-center text-xs font-mono text-muted-foreground bg-secondary/50 px-2 py-1">
      <CalendarDays className="w-3 h-3 mr-1.5" />
      Added&nbsp;<time dateTime={added_on}>{addedOn}</time>
    </div>
  );
}

/**
 * The readiness filter's four choices. Card 86bb8wx19.
 *
 * "ALL" is a sentinel rather than a FindingStatus, which is why this is not
 * just `FindingStatus | "ALL"` inline: the whole point of the control is that
 * one of its options is the absence of a filter, and giving that a name keeps
 * `statusFilter === "ALL"` readable at the two places that branch on it.
 */
type FindingFilter = FindingStatus | "ALL";

const FILTER_OPTIONS: ReadonlyArray<{ value: FindingFilter; label: string }> = [
  { value: "ALL", label: "All" },
  { value: "NOT READY", label: "Not Ready" },
  { value: "PARTIALLY READY", label: "Partially Ready" },
  { value: "COMPLETE", label: "Complete" },
];

/**
 * One frozen empty set, so a report with nothing pinned hands the same
 * reference out every render rather than a fresh one that invalidates every
 * dependency array reading it.
 */
const EMPTY_PINS: ReadonlySet<number> = new Set<number>();

export function ReportDetail() {
  const [, params] = useRoute("/reports/:id");
  // Strict, matching parsePathId on the server. parseInt("5abc") is 5, so
  // /reports/5abc used to load and display report 5 under a URL that does not
  // name it. The API closed that class this release; the client had the same
  // hole. Found by cross-model review.
  const raw = params?.id ?? "";
  const reportId = /^\d+$/.test(raw) ? Number(raw) : 0;

  const {
    data: report,
    isLoading,
    isFetching,
    error,
    refetch,
  } = useGetReport(reportId, {
    query: {
      enabled: !!reportId,
      queryKey: getGetReportQueryKey(reportId),
    },
  });

  // View state only. It never reaches the server and never reaches the PDF,
  // which is rendered from the rows by report-document.ts on the way out of the
  // download route. A filtered PDF would be a filtered client deliverable.
  const [statusFilter, setStatusFilter] = useState<FindingFilter>("ALL");

  /**
   * Which findings have an editor open, so the filter cannot take one off
   * screen while somebody is typing in it.
   *
   * The editors hold `editing` and the draft locally, so a card removed from
   * this list unmounts the conflict banner, the offer to load the latest
   * version, and the paragraph the PM typed, all at once and with nothing said.
   * A reload is the moment that happens: the other person's edit lands, the
   * finding stops matching the active filter or stops existing, and the button
   * the PM pressed to see more is what made their work disappear.
   *
   * The report id travels WITH the set rather than being repaired afterwards.
   * This page is rendered inside one route with a parameter, so moving from one
   * report to another re-renders the SAME component with a new id instead of
   * remounting it. An effect that cleared the pins after the fact still let one
   * commit through, and finding ids collide across reports freely, so that
   * commit could splice in a card for a finding of the new report that nobody
   * had deleted. Reading the ownership during render has no such window.
   *
   * Not reachable from the current UI, which routes through the dashboard. It
   * is here because it costs a comparison and would otherwise be found the hard
   * way by whoever adds a link from one report to the next.
   */
  const [pinState, setPinState] = useState<{
    reportId: number;
    ids: ReadonlySet<number>;
  }>(() => ({ reportId, ids: EMPTY_PINS }));
  const pinned: ReadonlySet<number> =
    pinState.reportId === reportId ? pinState.ids : EMPTY_PINS;
  /**
   * The last state each pinned finding was in while it still existed.
   *
   * A deleted finding has to be rendered from SOMETHING, and it cannot be the
   * report, which no longer contains it. Refreshed on every report that
   * arrives, so what survives a deletion is the last version anybody saw rather
   * than the version from whenever the editor happened to open: another
   * person's title edit followed by their delete would otherwise show a
   * two-edits-old title under a notice calling it the PM's own text.
   *
   * A ref, not state, because writing it must not cause a render: it is only
   * ever read on the render where the finding has already gone. Keyed by report
   * for the same reason the pins are.
   */
  const lastSeen = useRef<{ reportId: number; byId: Map<number, Finding> }>({
    reportId,
    byId: new Map(),
  });

  /**
   * A draft rescued from a deleted finding, in flight between two siblings.
   *
   * The finding editor and the add-finding form cannot see each other: the
   * form is rendered EARLIER in this tree, above the findings list, so the
   * draft travels through here.
   *
   * Keyed by report for the reason `pinState` above is, and carrying the
   * FINDING id as well, which is not the same guard. Two findings can be
   * orphaned at once and the repo already ships that fixture; a refusal
   * published with only a report id would render on both cards. `seq` is the
   * identity the consumer compares, because a second request for the same
   * finding after a refusal has to be distinguishable from a re-fire of the
   * first.
   *
   * React state rather than the stash: writing another component's
   * sessionStorage key from here would bypass the ownership freeze that
   * `restore()` exists to perform, and would silently overwrite a new-finding
   * draft the PM already had.
   */
  const [rescue, setRescue] = useState<{
    seq: number;
    reportId: number;
    findingId: number;
    draft: FindingDraft;
  } | null>(null);
  const [rescueResult, setRescueResult] = useState<{
    reportId: number;
    findingId: number;
    outcome:
      | { seq: number; accepted: true }
      | { seq: number; accepted: false; reason: string };
  } | null>(null);
  const rescueSeq = useRef(0);
  const rescuedCount = useRef(0);
  const [rescuedNote, setRescuedNote] = useState("");
  if (lastSeen.current.reportId !== reportId) {
    lastSeen.current = { reportId, byId: new Map() };
  }

  useEffect(() => {
    if (lastSeen.current.reportId !== reportId) return;
    for (const finding of report?.findings ?? []) {
      if (pinned.has(finding.id))
        lastSeen.current.byId.set(finding.id, finding);
    }
  }, [report, pinned, reportId]);

  /**
   * Set true when an editor closes, read once the DOM has caught up.
   *
   * Closing can remove the card in the same commit, and the control that held
   * focus goes with it. Deciding at the call site does not work: the most
   * common close is a status save that MOVED the finding out of the active
   * filter, and everything the handler can see about which findings match is
   * from the render before the save landed, so it concludes the card is staying
   * and focus falls to the top of the document.
   *
   * Asking afterwards whether focus was actually lost is closure-proof and
   * cannot steal a caret: if the card survived, its own Edit button already has
   * focus and this is a no-op.
   */
  const recoverFocus = useRef(false);
  useEffect(() => {
    if (!recoverFocus.current) return;
    recoverFocus.current = false;
    if (!document.activeElement || document.activeElement === document.body) {
      findingsHeadingRef.current?.focus();
    }
  });

  const setEditorOpen = useCallback(
    (forReport: number, findingId: number, open: boolean) => {
      // Functional and copied, never mutated in place. Mutating and returning
      // the same Set gives React an unchanged identity, so the update paints
      // only if something else happens to re-render this page, which on a page
      // that refetches on focus and reconnect looks like it works. Two editors
      // open at once is where it stops looking like it works.
      setPinState((previous) => {
        const base =
          previous.reportId === forReport ? previous.ids : EMPTY_PINS;
        if (base.has(findingId) === open && previous.reportId === forReport) {
          return previous;
        }
        // Armed HERE, where a card that was genuinely open is known to be going
        // away. Arming it at the top of this function armed it on EVERY editor
        // unmount, opened or not, because the cleanup fires for all of them: a
        // filter change, or a background refetch dropping a card the PM never
        // touched, would then hand focus to the findings heading and scroll a
        // 390px screen for no reason. Setting a ref to the same value twice is
        // harmless if React re-invokes this updater.
        if (!open) recoverFocus.current = true;
        const ids = new Set(base);
        if (open) ids.add(findingId);
        else ids.delete(findingId);
        return { reportId: forReport, ids };
      });
    },
    [],
  );

  /**
   * What was just deleted, for a screen reader.
   *
   * The card and its Delete button unmount together, so the component that did
   * the work cannot announce it. A sighted PM sees the card go; without this a
   * screen reader user gets silence and a list that is one item shorter.
   */
  const [deletedNote, setDeletedNote] = useState<string | null>(null);

  /**
   * Where focus goes when a finding is removed.
   *
   * The card that was deleted unmounts with the button that was focused inside
   * it, so without somewhere to send focus it falls to <body> and a keyboard or
   * screen reader user is dropped at the top of the document, on the one action
   * in the product that cannot be undone. The findings heading is the nearest
   * ancestor that always survives a delete.
   *
   * Focusing here rather than on a neighbouring finding's Delete button is
   * deliberate: landing focus on another DESTRUCTIVE control, immediately after
   * a destructive action, is how a second delete happens by reflex.
   */
  const findingsHeadingRef = useRef<HTMLHeadingElement>(null);
  const deletedCount = useRef(0);

  /**
   * Where focus and the announcement go when a successful Retry takes the whole
   * notice off the page.
   *
   * The notice unmounts with the focused button inside it, so without this
   * focus falls to <body> and the person who pressed Retry, having succeeded,
   * is dropped at the top of the document with nothing said. The page title is
   * the nearest thing that always survives, and it is where a reader would want
   * to be anyway: it names the report they are back on.
   *
   * `retryHadFocus` TRACKS FOCUS rather than recording a press. The first
   * version set it when Retry was pressed and cleared it only on success, so a
   * retry that ALSO failed left it armed: the PM moved on, some later automatic
   * refetch succeeded, and focus was stolen by a notice they had stopped
   * looking at. Raised by codex.
   *
   * It cannot be replaced by reading `document.activeElement` in the effect,
   * because by then the button is gone and `activeElement === body` is true
   * both when the body holds focus and when nothing does. Focus and blur on the
   * control itself make it a fact: React fires no blur on unmount, so the flag
   * is still true at the moment the notice disappears out from under it, which
   * is exactly the case that needs catching.
   */
  const titleRef = useRef<HTMLHeadingElement>(null);
  const retryHadFocus = useRef(false);
  const [refreshedNote, setRefreshedNote] = useState<string | null>(null);
  /**
   * A counter, because a live region only speaks when its contents CHANGE.
   *
   * The same sentence set twice is silence the second time, and a second
   * recovery is exactly what a PM on a bad connection reaches. The
   * finding-deleted region beside this one carries the same counter for the
   * same reason.
   */
  const refreshedCount = useRef(0);

  /**
   * Land the focus the notice takes with it, and say the refresh worked.
   *
   * Keyed on whether a refresh is currently failing. When that goes from true
   * to false the notice unmounts; if the Retry inside it held focus, focus has
   * nowhere to go. Declared here with the other hooks, above every early
   * return, because a hook below one of those is conditional and React does not
   * allow it.
   */
  const refreshIsFailing = Boolean(error) && Boolean(report);
  useEffect(() => {
    if (refreshIsFailing) return;
    if (!retryHadFocus.current) return;
    retryHadFocus.current = false;
    titleRef.current?.focus();
    refreshedCount.current += 1;
    setRefreshedNote(`Report refreshed. (${refreshedCount.current})`);
  }, [refreshIsFailing]);

  if (isLoading) {
    return (
      <Layout>
        <div className="flex-1 flex flex-col items-center justify-center p-12 text-muted-foreground">
          <Loader2 className="w-12 h-12 animate-spin mb-4 text-primary" />
          <p className="font-mono font-bold uppercase tracking-wider">
            Loading Report Data…
          </p>
        </div>
      </Layout>
    );
  }

  // THE TEST IS "IS THERE ANYTHING TO SHOW", NOT "WAS THERE AN ERROR". Card
  // 86bbeuwkm.
  //
  // This used to read `error || !report`, and the two are not the same thing.
  // React Query keeps the last good `data` and sets `error` beside it when a
  // REFETCH fails, so a report already on screen scored true here and the whole
  // page, including any editor the PM had open, was replaced by "could not be
  // found" while a perfectly good report sat in the cache. This page refetches
  // on its own when the tab regains focus, so on a jobsite with a weak signal
  // it is reached by leaving the app and coming back.
  //
  // `!report` still covers every case that genuinely has nothing to render: a
  // first load that failed, and a URL like /reports/5abc, which parses to id 0
  // and leaves the query disabled with no data and no error at all.
  //
  // A SETTLED ANSWER IS NOT A SIGNAL PROBLEM, and the first version of this
  // fix missed that. If another PM deletes the report while this one has it
  // open, the refetch comes back 404; access withdrawn comes back 403. Keeping
  // the report on screen there leaves a deleted report visible and editable
  // under a notice telling the PM to check a connection that is working
  // perfectly. `isSettledClientError` is the same rule the retry policy
  // already uses, so 408 and 429 stay on the stale path where they belong.
  // Raised by codex.
  if (!report || isSettledClientError(error)) {
    return (
      <Layout>
        <div className="container mx-auto px-4 py-12 max-w-3xl">
          {/* This stands in for the whole page, including the h1 at the top
              of the loaded report, so the panel carries the document's h1. */}
          <ErrorPanel heading="Error Loading Report">
            The requested report could not be found or an error occurred.
          </ErrorPanel>
        </div>
      </Layout>
    );
  }

  // Past this line there IS a report. `error` now means only that the copy on
  // screen could not be brought up to date, which is a caveat on it rather than
  // a replacement for it.
  const refreshFailed = Boolean(error);

  // Derived on every render rather than held in state. A second copy of the
  // list would go stale the moment a save replaces the report in the cache, and
  // the symptom would be a filtered view still showing a finding at its old
  // status. Eleven findings makes the cost of recomputing irrelevant.
  //
  // The ORDER is whatever the server sent, untouched. Since card 86bb8wwwz that
  // order is grouped by readiness, computed once on the server and shared by the
  // app and the PDF. Re-sorting here would be a second implementation of it.
  //
  // `matching` is the filter applied to the report, and on its own it is NOT
  // what any number the PM reads comes from. The counting rule is stated once,
  // beside the value it governs.
  const matching: Finding[] =
    statusFilter === "ALL"
      ? report.findings
      : report.findings.filter((finding) => finding.status === statusFilter);
  const matchingIds = new Set(matching.map((finding) => finding.id));
  const presentIds = new Set(report.findings.map((finding) => finding.id));

  // Findings the report still holds AND the page is about to draw. Both halves
  // are load-bearing and they fail in opposite directions.
  //
  // Counting `matching` alone calls a card the PM is looking at hidden, which
  // makes the filter they just used look broken. Counting everything RENDERED
  // includes findings the report no longer has, which are not part of the "of
  // N" at all and drive the difference below zero.
  const shownFromReport = report.findings.filter(
    (finding) => matchingIds.has(finding.id) || pinned.has(finding.id),
  );
  const hiddenCount = report.findings.length - shownFromReport.length;

  // Findings whose editor is open and which the report no longer contains at
  // all. They have no server position to be rendered at, so they go FIRST: the
  // one position that is stable and can be explained. An index remembered at
  // open would be meaningless by now, because the server groups findings by
  // readiness and renumbers on any other finding's status edit.
  const orphaned: Finding[] = [...pinned]
    .filter((id) => !presentIds.has(id))
    .map((id) => lastSeen.current.byId.get(id))
    .filter((finding): finding is Finding => Boolean(finding));

  // ONE array, ONE map, the same outer key per card. React matches keyed
  // siblings across reordering, so moving a card to the front preserves its
  // state and its draft; changing the key, or moving it under a different
  // parent, does not. That distinction is the entire mechanism here.
  const rendered: Finding[] = [...orphaned, ...shownFromReport];

  // Reset a filter that has outlived its control.
  //
  // The filter row only renders while the report HAS findings, so deleting the
  // last one takes the control off screen with statusFilter still set. The next
  // finding the PM adds by hand then lands in a list filtered by something they
  // can no longer see, and it simply does not appear. Rendering-phase state
  // update rather than an effect: React re-renders immediately with the new
  // value and nothing intermediate is painted. Raised twice in review,
  // independently.
  if (report.findings.length === 0 && statusFilter !== "ALL") {
    setStatusFilter("ALL");
  }

  return (
    // WRAPS THE WHOLE PAGE, and it has to, because the two sides of the
    // announcement sit far apart: every control that writes the report is
    // somewhere in this body, and so is every editor that needs to hear about a
    // write. Anything narrower would put a writer outside a listener's provider
    // and the write would be heard by nobody, which is the pre-fix behaviour
    // restored quietly. No count here on purpose: the population is pinned in
    // `own-write-sites`, and a second copy of a number is how the two disagree.
    //
    // `useCommitOwnWrite` throws without this, so a tree that loses the wrapper
    // fails loudly rather than going back to refusing the PM's own saves.
    <OwnWriteProvider>
      <Layout>
        <div className="bg-primary text-primary-foreground border-b border-border">
          <div className="container mx-auto px-4 md:px-8 py-6 max-w-5xl">
            <Button
              asChild
              variant="link"
              // The one `variant="link"` in the app, and it is not an inline
              // target: it sits alone on its row above the page title, in no
              // sentence, so WCAG's inline exception does not reach it. At 36px
              // it cleared the 24px AA floor and missed the 44px AAA one this
              // product holds. It was `p-0 h-auto mb-6`; `h-auto` never defeated
              // the height floor anyway, since `cn` merges and heights and
              // minimums are different conflict groups.
              //
              // `px-2` with `-ml-2` gives the hit box real width while leaving
              // the text optically aligned with the title below it. `mb-4` is the
              // exact absorb: the control gained 8px (36 to 44) and the margin
              // gives up the same 8 (24 to 16), so the header block keeps its
              // height and the link keeps symmetric space above and below.
              //
              // `active:underline` because the tint does not reach here. The
              // `link` variant opts out of the press overlay by zeroing the
              // elevate tokens, which was right while this was a 36px inline
              // link and is wrong now that it is a thumb-sized target: its only
              // other state is `hover:underline`, which never fires on a phone.
              className="text-primary-foreground/70 hover:text-primary-foreground active:underline px-2 -ml-2 font-mono text-xs uppercase mb-4 flex items-center w-fit"
            >
              <Link href="/">
                <ArrowLeft className="w-3 h-3 mr-1" /> Back to Dashboard
              </Link>
            </Button>

            <div className="flex flex-col md:flex-row md:items-end justify-between gap-6">
              <div>
                <div className="flex items-center gap-3 mb-3">
                  <span className="font-mono text-xs bg-primary-foreground/20 px-2 py-1">
                    ID: {String(report.id).padStart(5, "0")}
                  </span>
                  <StatusBadge
                    status={report.overall_status}
                    className="border-transparent"
                  />
                </div>
                {/* min-w-0 + break-words because a jobsite name is PM-typed and
                  unbounded ("Perry's - Cypress Wood - Bldg 2"), and this is the
                  page heading on a 390px phone. */}
                <h1
                  ref={titleRef}
                  // Focusable only programmatically: a destination for the focus
                  // move above, never a stop in the tab order. Same treatment as
                  // the findings heading and the error panel's own h1.
                  tabIndex={-1}
                  className="text-3xl md:text-4xl font-black tracking-tight uppercase min-w-0 break-words focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2"
                >
                  {report.project_name}
                </h1>
              </div>

              <div className="flex items-center gap-3">
                {/* Unconditional since 0.5.0. pdf_url used to be null whenever no
                  file had been written, which hid this control on exactly the
                  reports whose PDF the download route can now build on demand,
                  so they could never recover. */}
                <Button
                  asChild
                  className="bg-primary-foreground text-primary hover:bg-primary-foreground/90 rounded-none font-bold uppercase tracking-widest"
                  size="lg"
                >
                  <a
                    href={report.pdf_url}
                    target="_blank"
                    rel="noopener noreferrer"
                  >
                    <Download className="w-4 h-4 mr-2" />
                    Download PDF
                  </a>
                </Button>
              </div>
            </div>
          </div>
        </div>

        <div className="container mx-auto px-4 md:px-8 py-8 max-w-5xl space-y-12">
          {refreshFailed && (
            // Amber, not destructive red. This file's neighbour report-editors.tsx
            // already draws that line: amber for something the PM can carry on
            // through and put right, red for a stop. Nothing here is lost and the
            // report is still readable, so this is the first kind.
            //
            // role="status" rather than role="alert": polite, because this
            // arrives unprompted while the PM is reading, and an assertive region
            // interrupts a screen reader mid-sentence to deliver a caveat.
            //
            // Placed at the top of the content rather than beside the thing that
            // failed, because nothing in particular failed: the caveat is about
            // the whole page. On a 390px phone that also means it is the first
            // thing under the header instead of a scroll away.
            <div
              role="status"
              // A handle for scripts/mobile-gate.mjs, which measures this panel's
              // contrast against the pixels actually painted. `[role=status]` is
              // not unique on this page, and a selector that matches more than
              // one element makes the measurement throw rather than pick, which
              // reads in the gate's output as "not measured" and not as a fail.
              // Not a Tailwind class, so nothing here reaches the stylesheet.
              data-stale-refresh-notice=""
              className="border-2 border-amber-600 bg-amber-50 dark:bg-amber-950/40 p-3 text-sm font-medium flex flex-wrap items-center justify-between gap-3"
            >
              <p className="min-w-0 break-words">
                Could not refresh this report. Check your signal. What you see
                was loaded earlier and may be out of date.
              </p>
              {/* A diagnosis with no next step is the milder version of advice
                that cannot work, which this codebase has already been caught
                giving. The label changes while the request is in flight: a
                Retry that looks identical whether or not it is working reads as
                a dead button and gets pressed again. */}
              <RetryButton
                // The filled default rather than variant="outline", and the
                // honest reason is consistency, not a rescue. This fork's outline
                // variant has a border and NO fill, so its label sits on whatever
                // panel encloses it; that is what card 86bbetba6 fixed on the two
                // error screens, where the label measured 4.00 against a 4.50
                // floor on a red-tinted ground. Measured here before writing
                // this: on the pale amber panel the outline variant comes out at
                // 15.959 and would have passed perfectly well. It is filled
                // because a control whose legibility depends on the colour of the
                // box around it is one restyle away from that defect, and the
                // filled variant does not have that dependency. 17.176 measured.
                //
                // Passed explicitly because RetryButton REQUIRES it and supplies
                // no default, precisely so a shared component cannot silently
                // re-decide the measurement above.
                variant="default"
                size="sm"
                isRetrying={isFetching}
                label="Retry"
                retryingLabel="Retrying…"
                onRetry={() => void refetch()}
                // Not onClick: the question is whether this control holds focus
                // when the notice goes, and a keyboard user can arrive here by
                // tabbing without ever pressing it. The shared control forwards
                // these rather than owning them, because where focus LANDS after
                // the notice unmounts is a question only this page can answer.
                onFocus={() => {
                  retryHadFocus.current = true;
                }}
                onBlur={() => {
                  retryHadFocus.current = false;
                }}
                // touch-manipulation for the same reason every other target in
                // this product carries it: without it a phone waits ~300ms for a
                // possible double-tap before dispatching the click.
                className="rounded-none min-h-11 shrink-0 touch-manipulation"
                // Stays on THIS button alone. `scripts/mobile-gate.mjs` finds the
                // control by this attribute, and a selector matching more than
                // one element throws there, which reads as "not measured" rather
                // than as a failure. Five buttons sharing one handle would
                // quietly disarm the measurement, which is why RetryButton bakes
                // in no data attribute of its own.
                data-stale-refresh-retry=""
              />
            </div>
          )}

          {/* Summary Info */}
          <section className="grid grid-cols-1 md:grid-cols-3 gap-6">
            <div className="md:col-span-2 space-y-6">
              <Card className="rounded-none border-2 shadow-none bg-card">
                <CardHeader className="border-b border-border bg-secondary/30 pb-4">
                  <CardTitle className="text-sm font-black tracking-widest uppercase flex items-center">
                    <FileText className="w-4 h-4 mr-2" />
                    Executive Summary
                  </CardTitle>
                </CardHeader>
                <CardContent className="p-6">
                  <SummaryEditor report={report} />
                </CardContent>
              </Card>

              {/* Rendered whether or not there are any items, which the read-only
                version did not do. A report the model gave no action items is
                exactly the one a PM needs to be able to add some to. */}
              <Card className="rounded-none border-2 border-primary shadow-none bg-card">
                <CardHeader className="border-b border-border bg-primary text-primary-foreground pb-4">
                  <CardTitle className="text-sm font-black tracking-widest uppercase flex items-center">
                    <CheckSquare className="w-4 h-4 mr-2" />
                    Action Items for General Contractor
                  </CardTitle>
                </CardHeader>
                <CardContent className="p-6">
                  <ActionItemsEditor report={report} />
                </CardContent>
              </Card>
            </div>

            <div className="space-y-4">
              {/* Above the metadata rather than below it. This is the only thing
                on the page that says whether the general contractor actually
                has the document, which outranks when it was generated and by
                whom, and on a phone this column stacks under the summary so
                anything below the fold here is a scroll away. */}
              <DropboxDelivery report={report} />

              <div className="bg-secondary/30 border border-border p-4 font-mono text-sm space-y-4">
                <div>
                  <span className="text-muted-foreground uppercase text-xs block mb-1">
                    Generated On
                  </span>
                  <div className="flex items-center font-bold">
                    <Calendar className="w-4 h-4 mr-2 text-primary" />
                    {format(new Date(report.created_at), "PPP 'at' p")}
                  </div>
                </div>
                <div>
                  <span className="text-muted-foreground uppercase text-xs block mb-1">
                    Generated By
                  </span>
                  <div className="flex items-center font-bold">
                    <User
                      className="w-4 h-4 mr-2 shrink-0 text-primary"
                      aria-hidden="true"
                    />
                    {/* Always rendered, even when unowned: silently dropping the
                      row would leave the reader unsure whether the report has no
                      owner or the field simply failed to load. */}
                    {/* min-w-0 for the same reason as the report list: this is a
                      flex item, and break-words alone will not let it shrink
                      below its min-content width, so a long name pushes the
                      metadata panel wide instead of wrapping inside it. */}
                    <span className="min-w-0 break-words">
                      {report.created_by_name ?? "No owner recorded"}
                    </span>
                  </div>
                </div>
                {/* Always rendered now, including when there is no date. The
                  read-only page dropped the row entirely, which is fine to
                  read and impossible to edit: a PM correcting a date the model
                  missed had nothing to click. */}
                {/* Above the rest of the metadata, because the jobsite name is
                  the thing a PM checks first when a report looks wrong, and
                  because it is the only value in this panel that belongs to
                  something other than this report. */}
                <RenameProjectSection report={report} />
                <MoveReportSection report={report} />
                <div>
                  <span className="text-muted-foreground uppercase text-xs block mb-1">
                    Walkthrough Date
                  </span>
                  <div className="flex items-center font-bold">
                    <Clock
                      className="w-4 h-4 mr-2 shrink-0 text-primary"
                      aria-hidden="true"
                    />
                    <span
                      className={
                        report.walkthrough_date
                          ? undefined
                          : "text-muted-foreground font-normal"
                      }
                    >
                      {report.walkthrough_date ?? "Not recorded"}
                    </span>
                  </div>
                </div>
                <div>
                  <span className="text-muted-foreground uppercase text-xs block mb-1">
                    Total Findings
                  </span>
                  <div className="flex items-center font-bold">
                    {/* Deliberately NOT the brand mark. This labels a finding
                      count, and a logo here would read as a claim about the
                      defect tally rather than a label for it. The hard hat that
                      used to sit here was not a good icon for a count either. */}
                    <ClipboardList
                      className="w-4 h-4 mr-2 text-primary"
                      aria-hidden="true"
                    />
                    {report.findings.length} Issues Documented
                  </div>
                </div>
                {/* What the downloaded PDF prints in its header. Shown so a PM who
                  has already sent a copy to a general contractor knows that the
                  next download is a different revision, and can say which. */}
                <div>
                  <span className="text-muted-foreground uppercase text-xs block mb-1">
                    Revision
                  </span>
                  <div className="flex items-center font-bold">
                    <History
                      className="w-4 h-4 mr-2 shrink-0 text-primary"
                      aria-hidden="true"
                    />
                    {report.revision === 1
                      ? "1 (original)"
                      : `${report.revision}, edited ${format(new Date(report.updated_at), "PPP")}${
                          // Named when we know who, silent when we do not. "edited
                          // by unknown" would be noise on every report edited
                          // before attribution existed.
                          report.updated_by_name
                            ? ` by ${report.updated_by_name}`
                            : ""
                        }`}
                  </div>
                </div>
                <ReportDetailsEditor report={report} />
              </div>

              {/* Last thing in the column, below the metadata rather than beside
                the download. Removing a report is the only action on this page
                with no undo, and putting it next to the controls a PM uses on
                every visit is how a mis-tap happens. It is also the only one
                that is not about this report's contents, so it reads as a
                different kind of thing where it sits. */}
              <DeleteReportSection report={report} />
            </div>
          </section>

          {/* Findings Log */}
          <section>
            <div className="flex items-center mb-6 border-b-2 border-primary pb-2">
              {/* tabIndex -1 so a delete can hand focus here. Not reachable by
              tabbing, which is what -1 buys: it is a focus TARGET, not a stop
              on the way through the page. */}
              <h2
                ref={findingsHeadingRef}
                tabIndex={-1}
                className="text-xl font-bold tracking-tight uppercase flex items-center focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
              >
                <Wrench className="w-5 h-5 mr-3" />
                Inspection Log & Findings
              </h2>
            </div>

            {/* Above the list, not below it. On a 390px phone a control at the
            bottom of eleven findings is several screens down, and the moment a
            PM wants it is right after they have looked at what is already
            there. It also stays reachable when the list is empty, which is the
            case where adding one by hand matters most. */}
            <AddFindingSection
              report={report}
              /* Ownership compared during render, never repaired afterwards,
                for the same reason `pinned` is: this page re-renders with a
                new id instead of remounting, and finding ids collide across
                reports freely. */
              rescue={rescue?.reportId === reportId ? rescue : null}
              onRescueAccepted={(findingId) => {
                setRescue(null);
                setRescueResult({
                  reportId,
                  findingId,
                  outcome: { seq: rescueSeq.current, accepted: true },
                });
                // The counter is what makes a SECOND rescue audible. A live
                // region only speaks when its contents change, and this
                // sentence is identical every time.
                rescuedCount.current += 1;
                setRescuedNote(
                  `Your text is now in the New finding form. The screenshot did not come with it. (${rescuedCount.current})`,
                );
              }}
              onRescueRefused={(findingId, reason) => {
                setRescue(null);
                setRescueResult({
                  reportId,
                  findingId,
                  outcome: { seq: rescueSeq.current, accepted: false, reason },
                });
              }}
            />

            {/* Announcements for changes a screen reader would otherwise miss
            entirely: a card disappearing, and the list shrinking under a filter.
            polite rather than assertive, because neither interrupts anything the
            PM is in the middle of. */}
            {/* data-live names WHICH announcement this is. There are two polite
            regions on this page now that a jobsite can be renamed from the
            sidebar, and a positional query for the first one silently reads the
            wrong region. Named rather than ordered. */}
            <p
              data-live="finding-deleted"
              aria-live="polite"
              className="sr-only"
            >
              {deletedNote}
            </p>

            {/* Mounted always, contents toggled. A live region inserted at the
              same moment as its text is frequently not announced, because the
              reader has nothing to compare against; the region has to be there
              first. Same shape as the one above it. */}
            <p
              data-live="report-refreshed"
              aria-live="polite"
              className="sr-only"
            >
              {refreshedNote}
            </p>

            {/* Same shape and the same reason as its two siblings, including
              the counter behind it: a live region only speaks when its
              contents CHANGE, and two rescues in a row produce the identical
              sentence, so the second one would be silent. */}
            <p
              data-live="finding-rescued"
              aria-live="polite"
              className="sr-only"
            >
              {rescuedNote}
            </p>

            {report.findings.length > 0 && (
              <div className="mb-6 flex flex-col gap-2">
                <div
                  role="group"
                  aria-label="Filter findings by readiness"
                  className="flex flex-wrap gap-2"
                >
                  {FILTER_OPTIONS.map((option) => {
                    const active = statusFilter === option.value;
                    return (
                      <Button
                        key={option.value}
                        type="button"
                        variant={active ? "default" : "outline"}
                        // aria-pressed, not aria-selected: these are toggle
                        // buttons in a group, not tabs and not listbox options,
                        // and a screen reader has no other way to tell which one
                        // is on. The visual answer is a filled background, which
                        // announces nothing.
                        aria-pressed={active}
                        onClick={() => setStatusFilter(option.value)}
                        className="rounded-none font-bold uppercase text-xs min-h-11 touch-manipulation"
                      >
                        {option.label}
                      </Button>
                    );
                  })}
                </div>
                {/* Always mounted, with the TEXT conditional rather than the
                element. A live region is registered when it enters the
                accessibility tree and only announces later mutations, so a
                region that appears already populated announces nothing on the
                transition that matters: the first time a filter is applied.
                Switching back to All would likewise remove the region instead
                of saying the filter cleared. The deletedNote region above gets
                this right and this one did not. Found by the design specialist. */}
                <p
                  aria-live="polite"
                  className="font-mono text-xs uppercase text-muted-foreground min-h-4"
                >
                  {hiddenCount > 0
                    ? `Showing ${shownFromReport.length} of ${report.findings.length}. ${hiddenCount} hidden by this filter.`
                    : ""}
                </p>
              </div>
            )}

            {/* BOTH empty states ask `rendered`, not `report.findings`, and this
              is where the whole feature was reachable only by accident before.
              Two people on a report with ONE finding, the other person deletes
              the one this PM has open: `report.findings.length` falls to zero,
              the first branch wins, the list is never rendered, the editor
              unmounts and the draft is destroyed, while the PM is told the
              report has no findings. Every fixture with several findings passes
              that case without going near it.
              The SECOND condition still asks `report.findings.length`, because
              it picks the WORDS rather than the branch: a report that genuinely
              has no findings says so, and a report whose findings are all
              filtered away says that instead. */}
            {rendered.length === 0 && report.findings.length === 0 ? (
              <div className="text-center p-12 border border-dashed border-border bg-secondary/10">
                <p className="font-mono uppercase text-muted-foreground">
                  No specific findings documented.
                </p>
              </div>
            ) : rendered.length === 0 ? (
              // A different sentence from the one above, deliberately. This report
              // HAS findings; the filter is hiding all of them. Reusing "no
              // findings documented" here reads as data loss, and it is the state
              // a PM lands in by deleting the last finding matching an active
              // filter.
              <div className="text-center p-12 border border-dashed border-border bg-secondary/10 space-y-4">
                {/* Phrased around the filter rather than the predicate. The
                obvious wording, "No findings are {status}", reads as "No
                findings are not ready" for the most-used filter of the three,
                which is a double negative a PM has to read twice. Using the
                control's own label also keeps the server's enum casing out of
                the copy. */}
                <p className="font-mono uppercase text-muted-foreground">
                  No findings match the{" "}
                  {FILTER_OPTIONS.find((o) => o.value === statusFilter)?.label}{" "}
                  filter.
                </p>
                <Button
                  type="button"
                  variant="outline"
                  onClick={() => setStatusFilter("ALL")}
                  className="rounded-none font-bold uppercase text-xs min-h-11 touch-manipulation"
                >
                  Show all {report.findings.length}{" "}
                  {report.findings.length === 1 ? "finding" : "findings"}
                </Button>
              </div>
            ) : (
              <div className="space-y-6">
                {rendered.map((finding) => (
                  // key on finding.id, which is now the database row id rather
                  // than the position. Keying on a position meant every finding
                  // below an edited one got a new key whenever the list shifted.
                  <Card
                    key={finding.id}
                    // The chrome carries the state too, so a card with no work
                    // left in it is distinguishable from a scroll rather than
                    // only by reading. Colour is never the only signal: the
                    // label above says it in words.
                    className={cn(
                      "rounded-none border-2 shadow-none overflow-hidden group",
                      !presentIds.has(finding.id) && "border-destructive",
                    )}
                  >
                    {/* A LABEL at the top of the card, not an explanation.
                      One line, two mutually exclusive branches, so a card can
                      never carry both.

                      It is at the top because that is the only place a state
                      is legible while scrolling. The full explanation lives in
                      the editor's own notice, which sits below four inputs, a
                      dropdown and a textarea: roughly a screen and a half down
                      on a 390px phone, which is no use at all for telling this
                      card apart from live work.

                      Short enough for 12px uppercase mono. That treatment
                      carries a glanceable tag and loses a sentence: capitals
                      remove word shape and mono widens every glyph, which is
                      exactly wrong for prose read in daylight. */}
                    {!presentIds.has(finding.id) ? (
                      <p className="px-5 md:px-6 pt-4 font-mono text-xs uppercase tracking-wider text-destructive">
                        No longer in the report
                      </p>
                    ) : (
                      !matchingIds.has(finding.id) && (
                        <p className="px-5 md:px-6 pt-4 font-mono text-xs uppercase tracking-wider text-muted-foreground">
                          Editing ·{" "}
                          {FILTER_OPTIONS.find(
                            (o) => o.value === finding.status,
                          )?.label ?? finding.status}
                        </p>
                      )
                    )}
                    <FindingEditor
                      report={report}
                      finding={finding}
                      missingFromReport={!presentIds.has(finding.id)}
                      onRequestHandover={(findingId, draft) => {
                        rescueSeq.current += 1;
                        // Clearing the previous outcome in the same update as
                        // the new request, or a card that was refused once
                        // would still be rendering that refusal while its
                        // second attempt is in flight.
                        setRescueResult(null);
                        setRescue({
                          seq: rescueSeq.current,
                          reportId,
                          findingId,
                          draft,
                        });
                      }}
                      handoverResult={
                        rescueResult &&
                        rescueResult.reportId === reportId &&
                        rescueResult.findingId === finding.id
                          ? rescueResult.outcome
                          : null
                      }
                      onEditingChange={(open) =>
                        setEditorOpen(report.id, finding.id, open)
                      }
                      onDeleted={(removed) => {
                        // The counter is not decoration. display_order is
                        // renumbered after every delete and model-written titles
                        // repeat, so two deletions can produce the exact same
                        // sentence. React does not touch the text node when the
                        // string is unchanged, no mutation is observed, and the
                        // second deletion announces nothing. The count is
                        // sr-only-adjacent noise that nobody reads visually and
                        // makes each announcement a real change.
                        deletedCount.current += 1;
                        setDeletedNote(
                          `Deleted finding ${removed.display_order}, ${removed.title}. (${deletedCount.current})`,
                        );
                        findingsHeadingRef.current?.focus();
                      }}
                    >
                      <div className="flex flex-col md:flex-row">
                        {/* Image Area */}
                        {finding.screenshot_url ? (
                          <div className="md:w-1/3 bg-black relative min-h-[200px] border-b md:border-b-0 md:border-r border-border">
                            <img
                              src={finding.screenshot_url}
                              alt={finding.title}
                              /* A turned picture is FITTED, not cropped, and
                               that is the difference between showing the
                               defect and showing a band of wall. This box is
                               about 1.75 times as wide as it is tall, so a
                               landscape frame fills it with almost no loss
                               while a picture turned a quarter is portrait and
                               would be cropped to roughly its middle third,
                               which is exactly where the thing a PM turned it
                               to see usually is not. 180 is left cropping
                               because it does not change the proportions. */
                              className={
                                finding.screenshot_rotation === 90 ||
                                finding.screenshot_rotation === 270
                                  ? "absolute inset-0 w-full h-full object-contain object-center opacity-90 group-hover:opacity-100 transition-opacity"
                                  : "absolute inset-0 w-full h-full object-cover object-center opacity-90 group-hover:opacity-100 transition-opacity"
                              }
                            />
                            {/* The whole badge is conditional, not just the text
                            inside it. A finding a PM added by hand has no
                            timestamp, and rendering `{null}` here is legal
                            TypeScript that produces a black box with a clock
                            icon and nothing after it, floating over their
                            photo. React drops the null, the compiler is happy,
                            and only a person looking at the screen can tell
                            anything is wrong. */}
                            {finding.timestamp && (
                              <div className="absolute top-2 left-2 bg-black/80 text-white font-mono text-xs px-2 py-1 flex items-center">
                                <Clock className="w-3 h-3 mr-1.5" />
                                {finding.timestamp}
                              </div>
                            )}
                          </div>
                        ) : (
                          <div className="md:w-1/3 bg-secondary flex items-center justify-center min-h-[200px] border-b md:border-b-0 md:border-r border-border">
                            <div className="text-center text-muted-foreground font-mono">
                              {/* Clock and timestamp travel together. The icon is
                              there to say "this is a moment in the video", so
                              on a finding that has no such moment it is not a
                              neutral decoration, it is a claim about where the
                              finding came from. */}
                              {finding.timestamp && (
                                <>
                                  <Clock className="w-4 h-4 mx-auto mb-2" />
                                  <span className="text-xs">
                                    {finding.timestamp}
                                  </span>
                                </>
                              )}
                              <span className="block mt-1 text-[10px] uppercase">
                                No Image Available
                              </span>
                            </div>
                          </div>
                        )}

                        {/* Content Area */}
                        <div className="md:w-2/3 p-5 md:p-6 flex flex-col justify-between">
                          <div>
                            <div className="flex justify-between items-start mb-3 gap-4">
                              {/* min-w-0 + break-words: the title is model-generated
                              and now PM-editable, so it is unbounded text in a
                              flex row on a 390px screen. */}
                              <h3 className="font-bold text-lg uppercase leading-tight min-w-0 break-words">
                                {finding.title}
                              </h3>
                              <StatusBadge
                                status={finding.status}
                                className="flex-shrink-0"
                              />
                            </div>

                            <div className="flex flex-wrap gap-3 mb-4">
                              <div className="flex items-center text-xs font-mono text-muted-foreground bg-secondary/50 px-2 py-1">
                                <MapPin className="w-3 h-3 mr-1.5" />
                                {finding.location}
                              </div>
                              {finding.trade && (
                                <div className="flex items-center text-xs font-mono text-muted-foreground bg-secondary/50 px-2 py-1">
                                  <HardHat
                                    className="w-3 h-3 mr-1.5"
                                    aria-hidden="true"
                                  />
                                  {finding.trade}
                                </div>
                              )}
                              {/*
                              The day this finding entered the report, so a GC
                              re-reading an updated copy can see which items are
                              new. Card 86bb8wxbu.

                              The word "Added" is not decoration. This card can
                              already show a video timestamp, and two bare
                              numbers next to each other is how "11:03" starts
                              being read as a time of day. The label is what
                              keeps the two apart.
                            */}
                              <AddedOnChip added_on={finding.added_on} />
                            </div>

                            <p className="text-sm text-foreground/80 leading-relaxed whitespace-pre-wrap">
                              {finding.description}
                            </p>

                            {/* On the READ-ONLY card, not inside the editor.
                              Choosing a frame bumps the report revision, and
                              every open editor froze its own copy of that
                              revision when it opened, so a trigger inside the
                              editor would refuse the PM's next save and blame a
                              change they made themselves. */}
                            <FramePicker report={report} finding={finding} />
                            <RestoreOriginalFrame
                              report={report}
                              finding={finding}
                            />
                            {/* Alongside the picker and for the same reason: on
                              the read-only card, never inside the editor, whose
                              frozen revision a turn would invalidate. */}
                            <RotateScreenshot
                              report={report}
                              finding={finding}
                            />
                          </div>
                        </div>
                      </div>
                    </FindingEditor>
                  </Card>
                ))}
              </div>
            )}
          </section>
        </div>
      </Layout>
    </OwnWriteProvider>
  );
}
