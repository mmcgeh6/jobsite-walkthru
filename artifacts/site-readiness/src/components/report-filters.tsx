import { useEffect, useRef, useState } from "react";
import { Search, X } from "lucide-react";
import {
  useListProjects,
  useListReportOwners,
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
  OWNER_ANY,
  OWNER_MINE,
  OWNER_UNOWNED,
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
 * Every control is at least 44px tall. That is the minimum comfortable touch
 * target, and this is a tool used one-handed on a construction site, not a
 * desktop form. The rest of the product does not meet this yet (card 86bb52q98
 * carries that sweep); new controls are held to it from the start.
 */
const CONTROL = "min-h-11 font-mono text-sm rounded-none touch-manipulation";

export interface ReportFiltersProps {
  filters: ReportFilters;
  onChange: (next: ReportFilters) => void;
  /** Total rows the current filters matched, for the counter. */
  matchCount: number;
  /** Total rows that exist, filtered or not. Undefined while stats load. */
  totalCount: number | undefined;
}

export function ReportFiltersBar({
  filters,
  onChange,
  matchCount,
  totalCount,
}: ReportFiltersProps) {
  const currentUser = useCurrentUser();
  const projectsQuery = useListProjects();
  const ownersQuery = useListReportOwners();

  // The input is uncontrolled by the URL between keystrokes: typing updates
  // local state immediately (so the field never lags a finger) and the URL only
  // after the pause. Seeding from props keeps a filter restored from the URL,
  // or cleared by the Clear button, visible in the box.
  const [searchDraft, setSearchDraft] = useState(filters.search);
  useEffect(() => {
    setSearchDraft(filters.search);
  }, [filters.search]);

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
    // searchDraft is genuinely the only input that should (re)start the timer.
  }, [searchDraft]);

  const hasActiveFilter = hasActiveFilters(filters);

  // Owners the dropdown offers, with the current user folded into "Mine" rather
  // than listed twice. "Mine" is offered even when they have created nothing,
  // because "show me mine" answered with an empty list is true, while hiding the
  // option makes the control silently different for the 10 of 11 users who have
  // never generated a report.
  const owners = (ownersQuery.data?.owners ?? []).filter(
    (owner) => owner.id !== currentUser?.id,
  );
  const ownersFailed = ownersQuery.isError;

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
              maxLength={120}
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
              filters.projectId === null ? "all" : String(filters.projectId)
            }
            onValueChange={(value) =>
              onChange({
                ...filters,
                projectId: value === "all" ? null : Number(value),
              })
            }
          >
            <SelectTrigger id="report-project" className={`${CONTROL} mt-1.5`}>
              <SelectValue placeholder="All projects" />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="all">All projects</SelectItem>
              {(projectsQuery.data ?? []).map((project) => (
                <SelectItem key={project.id} value={String(project.id)}>
                  {project.name}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>

        <div className="min-w-0">
          <Label
            htmlFor="report-owner"
            className="text-xs font-mono uppercase tracking-wider text-muted-foreground"
          >
            Owner
          </Label>
          <Select
            value={filters.owner}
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
            onValueChange={(value) =>
              onChange({ ...filters, sort: value as ReportFilters["sort"] })
            }
          >
            <SelectTrigger id="report-sort" className={`${CONTROL} mt-1.5`}>
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="newest">Newest first</SelectItem>
              <SelectItem value="oldest">Oldest first</SelectItem>
            </SelectContent>
          </Select>
        </div>
      </div>

      <div className="flex items-center justify-between gap-3 flex-wrap">
        <p
          className="text-xs font-mono text-muted-foreground"
          aria-live="polite"
        >
          {/* "N OF M" only while something is filtered: with no filter active
              the two numbers are the same, and showing "6 OF 6" reads as though
              something were being hidden. */}
          {hasActiveFilter && totalCount !== undefined
            ? `${matchCount} OF ${totalCount} RECORDS`
            : `${matchCount} RECORDS FOUND`}
        </p>
        {hasActiveFilter && (
          <Button
            type="button"
            variant="outline"
            onClick={() => onChange(EMPTY_FILTERS)}
            className="min-h-11 font-mono text-xs uppercase rounded-none border-2 touch-manipulation"
          >
            <X className="h-3 w-3 mr-2" aria-hidden="true" />
            Clear filters
          </Button>
        )}
      </div>
    </div>
  );
}
