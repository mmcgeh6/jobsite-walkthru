import { useEffect, useRef, useState } from "react";
import { Search, X } from "lucide-react";
import {
  useListProjects,
  useListReportOwners,
  getListProjectsQueryKey,
  getListReportOwnersQueryKey,
} from "@workspace/api-client-react";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Button } from "@/components/ui/button";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { useCurrentUser } from "@/lib/auth";
import {
  EMPTY_FILTERS,
  hasActiveFilters,
  hasNonDefaultView,
  OWNER_ANY,
  OWNER_MINE,
  OWNER_UNOWNED,
  SEARCH_MAX_LENGTH,
  SORT_NEWEST,
  SORT_OLDEST,
  type ReportFilters,
} from "@/lib/report-filters";

/**
 * How long the search box waits before the value reaches the URL and the query.
 *
 * Filtering runs on the server, so every keystroke would otherwise be a request
 * from a phone on jobsite cellular. 300ms is the usual "finished a word" pause.
 */
const SEARCH_DEBOUNCE_MS = 300;

/**
 * The project control's "no filter" value. Written down rather than inlined as
 * "all" in three places: it happens to equal OWNER_ANY today, which is a
 * coincidence of spelling and not a shared meaning.
 */
const PROJECT_ANY = "all";

/**
 * How long the project and owner option lists stay fresh.
 *
 * They change when a report or a project is created, and job-status-panel
 * invalidates both keys at exactly that moment. Without this they are stale on
 * arrival, so every window focus on a phone re-issues them alongside the list.
 *
 * Creation stopped being the only moment on card 86bb4p7af: a project can now
 * be RENAMED and DELETED, and either leaves this list holding a name that no
 * longer exists, for up to five minutes, on the one control a PM uses to find a
 * report. Both operations invalidate listProjects themselves, which is what
 * keeps this staleTime safe. Do not add a third writer without doing the same;
 * this comment said "only when created" for exactly one card too long.
 *
 * The third writer arrived on card 86bb0vkvw: a report can be RE-FILED under a
 * different jobsite, which changes each project's report count and can empty a
 * jobsite entirely. It invalidates listProjects too, so the rule above still
 * holds; this line is the sentence above being obeyed rather than repeated.
 */
const OPTIONS_STALE_TIME_MS = 5 * 60 * 1000;

/**
 * Every control is at least 44px tall. That is the minimum comfortable touch
 * target, and this is a tool used one-handed on a construction site, not a
 * desktop form.
 *
 * The shared primitives carry that floor themselves now, so the height token
 * here is redundant. It stays deliberately: `components/ui` is a vendored
 * shadcn fork, and a re-vendor resets the primitives while this constant keeps
 * holding the line. See the touch-target gotcha in CLAUDE.md.
 */
const CONTROL = "min-h-11 font-mono text-sm rounded-none touch-manipulation";

export interface ReportFiltersProps {
  filters: ReportFilters;
  onChange: (next: ReportFilters) => void;
  /**
   * Reset every filter to its default. Separate from `onChange(EMPTY_FILTERS)`
   * because a reset also has to abandon a search the PM typed but never
   * committed, and only the parent can coordinate that with the list's own
   * Clear button.
   */
  onClear: () => void;
  /**
   * Bumped by the parent on every reset. It is in the dependency array of both
   * search effects, and that is the entire point: clearing filters when the
   * draft has not landed yet changes NEITHER `filters.search` (already "") nor
   * `searchDraft`, so without this neither effect re-runs, the pending timer is
   * never cleared, and it fires ~300ms later and puts the abandoned search back
   * in the URL. Reproduced before it was fixed.
   */
  resetSignal: number;
  /** Rows currently on screen. May lag the filters while `isStale` is true. */
  matchCount: number;
  /** Total rows that exist, filtered or not. Undefined while stats load. */
  totalCount: number | undefined;
  /** No answer yet. The counter must not assert a number. */
  isLoading: boolean;
  /** The request failed. "0 RECORDS" here would contradict the error panel. */
  isError: boolean;
  /** Rows on screen belong to the previous filters. */
  isStale: boolean;
}

export function ReportFiltersBar({
  filters,
  onChange,
  onClear,
  resetSignal,
  matchCount,
  totalCount,
  isLoading,
  isError,
  isStale,
}: ReportFiltersProps) {
  const currentUser = useCurrentUser();
  const projectsQuery = useListProjects({
    query: {
      queryKey: getListProjectsQueryKey(),
      staleTime: OPTIONS_STALE_TIME_MS,
    },
  });
  const ownersQuery = useListReportOwners({
    query: {
      queryKey: getListReportOwnersQueryKey(),
      staleTime: OPTIONS_STALE_TIME_MS,
    },
  });

  // The input is uncontrolled by the URL between keystrokes: typing updates
  // local state immediately (so the field never lags a finger) and the URL only
  // after the pause. Seeding from props keeps a filter restored from the URL,
  // or cleared by the Clear button, visible in the box.
  const [searchDraft, setSearchDraft] = useState(filters.search);
  useEffect(() => {
    setSearchDraft(filters.search);
  }, [filters.search, resetSignal]);

  // The debounce timer must act on the filters as they are WHEN IT FIRES, not
  // as they were when it was scheduled. Both are recreated by the parent on
  // every render, so they cannot go in the dependency array (the timer would
  // restart on each render and never fire), and closing over them directly is
  // a real bug rather than a lint technicality: type a search, change the
  // project dropdown inside the 300ms window, and the pending timer emits the
  // OLD project alongside the new search, silently undoing the choice the PM
  // just made and fetching the wrong set. A ref is read at fire time, so the
  // timer sees the change instead of overwriting it.
  // Written in an effect rather than during render. React can render a
  // component and throw the result away; a render-phase write would leak that
  // discarded render's filters into a debounce callback that is about to fire
  // against the committed tree. No dependency array, so it tracks every commit.
  const latest = useRef({ filters, onChange });
  useEffect(() => {
    latest.current = { filters, onChange };
  });

  useEffect(() => {
    if (searchDraft === latest.current.filters.search) return;
    const timer = setTimeout(() => {
      latest.current.onChange({
        ...latest.current.filters,
        search: searchDraft,
      });
    }, SEARCH_DEBOUNCE_MS);
    return () => clearTimeout(timer);
    // searchDraft is the only input that should START the timer; resetSignal is
    // here to STOP it (see the prop's doc comment).
  }, [searchDraft, resetSignal]);

  // Two predicates, deliberately. hasActiveFilter answers "is something hidden"
  // and drives the counter's phrasing; hasNonDefault answers "is this the
  // default view" and drives the Clear control, which must also be able to undo
  // a sort even though sorting hides nothing.
  const hasActiveFilter = hasActiveFilters(filters);
  const hasNonDefault = hasNonDefaultView(filters);

  // Owners the dropdown offers, with the current user folded into "Mine" rather
  // than listed twice. "Mine" is offered even when they have created nothing,
  // because "show me mine" answered with an empty list is true, while hiding the
  // option makes the control silently different for the 10 of 11 users who have
  // never generated a report.
  const owners = (ownersQuery.data?.owners ?? []).filter(
    (owner) => owner.id !== currentUser?.id,
  );

  // The current user's own id is stripped from `owners` above, so a link shared
  // as ?owner=3 and opened BY user 3 selects a value the control does not list.
  // Radix renders the placeholder only when nothing is selected; a set but
  // unlisted value renders a completely blank trigger, permanently, while the
  // list is genuinely narrowed. Fold it back into the option that represents it.
  const ownerValue =
    currentUser !== undefined && filters.owner === String(currentUser.id)
      ? OWNER_MINE
      : filters.owner;

  // Same failure, different cause: a bookmarked ?project=4 or ?owner=9 selects
  // a value that is not in the options while the list is still loading, and
  // FOREVER if that request failed. A blank disabled control hiding rows the PM
  // cannot see the reason for is a dead end, so name the id until the real
  // label arrives.
  const projects = projectsQuery.data ?? [];
  const unlistedProjectId =
    filters.projectId !== null &&
    !projects.some((project) => project.id === filters.projectId)
      ? filters.projectId
      : null;
  const unlistedOwnerId =
    /^\d+$/.test(ownerValue) &&
    !owners.some((owner) => String(owner.id) === ownerValue)
      ? ownerValue
      : null;
  // "The list could not be loaded" has to last until one actually IS loaded,
  // not until the next attempt merely starts.
  //
  // `isError` alone is the obvious spelling and it is wrong in a way nothing on
  // screen explains. React Query resets a query that holds NO DATA back to
  // `pending` the moment it refetches, so `isError` goes false at the start of
  // every background recheck, and the app does one of those every time a PM
  // returns to the tab. For the length of that request the sentence explaining
  // the failure disappears and the dropdown switches back on holding nothing
  // but "All projects", which reads as an account with no jobsites rather than
  // as a list that could not be fetched. It reappears only if the retry also
  // fails, so the worse the signal, the more it flickers.
  //
  // Reading "has no data and has errored at least once" instead makes the
  // notice survive the whole attempt and disappear on success, which is the
  // only event that actually changes what the PM can do. `errorUpdateCount`
  // rather than a latch in state: it is already the count React Query keeps for
  // this, and a `useState` mirror of it would need its own reset path on every
  // route that remounts this bar.
  //
  // THE OTHER HALF IS A DELIBERATE BEHAVIOUR CHANGE, recorded here so nobody
  // reads it as an oversight and reverts to `isError`. Once a list has loaded
  // successfully, a LATER failed refetch no longer shows the notice: the
  // `data === undefined` half is false, so the dropdown keeps offering the list
  // it already has. That is the right outcome. The PM can still pick from it,
  // and the only thing they lose is a jobsite created in the last few minutes.
  // Saying "unavailable" over a list that is visibly on screen and working
  // would be the lie. The notice is for the case where there is nothing to
  // choose from at all.
  const ownersFailed =
    ownersQuery.data === undefined && ownersQuery.errorUpdateCount > 0;
  const projectsFailed =
    projectsQuery.data === undefined && projectsQuery.errorUpdateCount > 0;

  // "N OF M" only while something is actually hidden: with nothing filtered the
  // two numbers are equal, and "6 OF 6" reads as though something were being
  // held back.
  const countLabel = isLoading
    ? "COUNTING…"
    : isError
      ? "COUNT UNAVAILABLE"
      : isStale
        ? "UPDATING…"
        : hasActiveFilter && totalCount !== undefined
          ? `${matchCount} OF ${totalCount} RECORDS`
          : `${matchCount} RECORDS FOUND`;

  return (
    <div className="space-y-3">
      {/* Search on its own row, the three dropdowns in a grid beneath it.
          Stacking all four vertically is what the first version did, and at
          390x844 the bar then ran ~700px: a PM opening the app to find a
          report had to scroll past the entire filter set before seeing a
          single result, which is the main thing they came to do. Two columns
          costs one row instead of three. */}
      <div>
        <div className="min-w-0">
          <Label
            htmlFor="report-search"
            className="text-xs font-mono uppercase tracking-wider text-muted-foreground"
          >
            Search
          </Label>
          <div className="relative mt-1.5">
            <Search
              className="absolute left-3 top-1/2 -translate-y-1/2 h-4 w-4 text-muted-foreground pointer-events-none"
              aria-hidden="true"
            />
            <Input
              id="report-search"
              name="report-search"
              type="search"
              value={searchDraft}
              onChange={(event) => setSearchDraft(event.target.value)}
              // Shows the shape of a real jobsite name rather than naming the
              // field twice. The label already says what this is.
              placeholder="Perry's, 136 30th…"
              // Off, and deliberately: a browser offering saved form values
              // here would suggest whatever else the PM has typed into a field
              // called search anywhere else, and password managers latch onto
              // unlabelled text inputs.
              autoComplete="off"
              // Jobsite names are proper nouns and abbreviations. A red squiggle
              // under every one of them is noise.
              spellCheck={false}
              // maxLength matches the API's own limit, so the field cannot
              // build a request the server is going to reject.
              maxLength={SEARCH_MAX_LENGTH}
              className={`${CONTROL} pl-9`}
            />
          </div>
        </div>
      </div>

      <div className="grid grid-cols-2 gap-3 sm:grid-cols-3">
        <div className="min-w-0">
          <Label
            htmlFor="report-project"
            className="text-xs font-mono uppercase tracking-wider text-muted-foreground"
          >
            Project
          </Label>
          <Select
            value={
              filters.projectId === null
                ? PROJECT_ANY
                : String(filters.projectId)
            }
            onValueChange={(value) =>
              onChange({
                ...filters,
                projectId: value === PROJECT_ANY ? null : Number(value),
              })
            }
            disabled={projectsFailed}
          >
            <SelectTrigger
              id="report-project"
              className={`${CONTROL} mt-1.5`}
              aria-describedby={
                projectsFailed ? "report-project-error" : undefined
              }
            >
              <SelectValue placeholder="All projects" />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value={PROJECT_ANY}>All projects</SelectItem>
              {unlistedProjectId !== null && (
                <SelectItem value={String(unlistedProjectId)}>
                  {`Project #${unlistedProjectId}`}
                </SelectItem>
              )}
              {projects.map((project) => (
                <SelectItem key={project.id} value={String(project.id)}>
                  {project.name}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          {/* The same treatment the Owner control gets. Without it a failed
              projects request renders a dropdown holding only "All projects",
              which is indistinguishable from an account that has none. */}
          {projectsFailed && (
            <p
              id="report-project-error"
              className="mt-1.5 text-xs font-mono text-muted-foreground"
            >
              Project list unavailable. Check your signal.
            </p>
          )}
        </div>

        <div className="min-w-0">
          <Label
            htmlFor="report-owner"
            className="text-xs font-mono uppercase tracking-wider text-muted-foreground"
          >
            Owner
          </Label>
          <Select
            value={ownerValue}
            onValueChange={(value) => onChange({ ...filters, owner: value })}
            disabled={ownersFailed}
          >
            <SelectTrigger
              id="report-owner"
              className={`${CONTROL} mt-1.5`}
              aria-describedby={ownersFailed ? "report-owner-error" : undefined}
            >
              <SelectValue placeholder="All owners" />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value={OWNER_ANY}>All owners</SelectItem>
              <SelectItem value={OWNER_MINE}>Mine</SelectItem>
              {ownersQuery.data?.has_unowned ? (
                <SelectItem value={OWNER_UNOWNED}>No owner recorded</SelectItem>
              ) : null}
              {unlistedOwnerId !== null && (
                <SelectItem value={unlistedOwnerId}>
                  {`Owner #${unlistedOwnerId}`}
                </SelectItem>
              )}
              {owners.map((owner) => (
                <SelectItem key={owner.id} value={String(owner.id)}>
                  {owner.name}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          {/* A disabled control with no stated reason is how a PM gets stuck
              with no idea what the app wants. Same rule the generate button
              follows on this page. */}
          {ownersFailed && (
            <p
              id="report-owner-error"
              className="mt-1.5 text-xs font-mono text-muted-foreground"
            >
              Owner list unavailable. Check your signal.
            </p>
          )}
        </div>

        <div className="min-w-0">
          <Label
            htmlFor="report-sort"
            className="text-xs font-mono uppercase tracking-wider text-muted-foreground"
          >
            Sort
          </Label>
          <Select
            value={filters.sort}
            // Narrowed, not cast. `value as ReportFilters["sort"]` type-checks
            // for any string, so a mistyped SelectItem would round-trip through
            // the URL and snap back to the default with no error anywhere.
            onValueChange={(value) =>
              onChange({
                ...filters,
                sort: value === SORT_OLDEST ? SORT_OLDEST : SORT_NEWEST,
              })
            }
          >
            <SelectTrigger id="report-sort" className={`${CONTROL} mt-1.5`}>
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value={SORT_NEWEST}>Newest first</SelectItem>
              <SelectItem value={SORT_OLDEST}>Oldest first</SelectItem>
            </SelectContent>
          </Select>
        </div>
      </div>

      {/* min-h-11 on the ROW, not just the button. The Clear control appears
          300ms after the first keystroke, and without a reserved height the
          whole grid below jumped ~28px down at exactly the moment the PM is
          reaching for a card. */}
      <div className="flex min-h-11 items-center justify-between gap-3 flex-wrap">
        <p
          className="text-xs font-mono text-muted-foreground"
          aria-live="polite"
        >
          {/* The counter must not assert a number it does not have. It used to
              read "0 RECORDS FOUND" over the first-load spinner and, worse,
              over the error panel that says nothing has been lost. All of this
              is announced by aria-live, so a wrong number is read out and then
              corrected. */}
          {countLabel}
        </p>
        {hasNonDefault && (
          <Button
            type="button"
            variant="outline"
            onClick={onClear}
            className="min-h-11 font-mono text-xs uppercase rounded-none border-2 touch-manipulation"
          >
            <X className="h-3 w-3 mr-2" aria-hidden="true" />
            {/* Says "filters" but also resets sort, which is the honest label
                for a control that returns the view to its default. */}
            Clear filters
          </Button>
        )}
      </div>
    </div>
  );
}
