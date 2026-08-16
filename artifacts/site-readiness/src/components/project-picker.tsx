import { useState, useMemo } from "react";
import {
  Check,
  ChevronsUpDown,
  Plus,
  Loader2,
  AlertCircle,
  ArrowLeft,
} from "lucide-react";
import { useListProjects } from "@workspace/api-client-react";
import { Button } from "@/components/ui/button";
import { RetryButton } from "@/components/retry-button";
import { isRetryingAfterFailure } from "@/lib/query-retry";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Command,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
} from "@/components/ui/command";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";
import { cn } from "@/lib/utils";
import {
  disambiguatorsFor,
  normaliseProjectName,
} from "@/lib/duplicate-project-names";

// What the parent needs to send to /generate. Exactly one of the two, which
// mirrors the API contract: the server rejects both and neither with a 400.
export type ProjectSelection =
  | { kind: "existing"; id: number; name: string }
  | { kind: "new"; name: string };

interface ProjectPickerProps {
  value: ProjectSelection | null;
  onChange: (value: ProjectSelection | null) => void;
  disabled?: boolean;
}

export function ProjectPicker({
  value,
  onChange,
  disabled,
}: ProjectPickerProps) {
  const [open, setOpen] = useState(false);
  // Two modes on one control: pick from the list, or type a name for a site
  // that has never been filmed. Kept as local state rather than a route or a
  // dialog so creating a project stays part of the same upload, which is the
  // whole point of the card.
  const [creating, setCreating] = useState(false);
  const [draftName, setDraftName] = useState("");

  const projectsQuery = useListProjects();
  const { data: projects = [], isError, isFetching, refetch } = projectsQuery;
  // See `isRetryingAfterFailure`: `isError` alone unmounts this panel, and its
  // Retry with it, the instant that Retry is pressed.
  const failed = isError || isRetryingAfterFailure(projectsQuery);
  const isLoading = projectsQuery.isLoading && !failed;

  /**
   * Which rows need a second line to tell them apart (card 86bbetbae).
   *
   * Computed over the WHOLE list rather than the filtered view, on purpose. A
   * search narrowing the list to one "Perry's" would otherwise drop the mark
   * from the row that is still ambiguous the moment the search is cleared, and
   * the PM is choosing between things they can no longer both see.
   */
  const disambiguators = useMemo(() => disambiguatorsFor(projects), [projects]);

  // Names are not unique by design (several jobsites are called "Perry's"), so a
  // collision is legal and must not block. It is still worth surfacing, because
  // the far more common case is a PM about to create a second row for a site
  // that is already in the list.
  // Through the SAME rule the row marking uses. This used to hand-roll its own
  // trim-and-lowercase, so the two agreed only by coincidence of spelling:
  // widening one without the other would have this warn about a duplicate while
  // neither row got a disambiguator, or the reverse. That is the repository's
  // own "fix one twin, leave the other" failure, and nothing greps them
  // together.
  const duplicateOf = useMemo(() => {
    const key = normaliseProjectName(draftName);
    if (!key) return null;
    return projects.find((p) => normaliseProjectName(p.name) === key) ?? null;
  }, [draftName, projects]);

  const commitDraft = (name: string) => {
    const trimmed = name.trim();
    onChange(trimmed ? { kind: "new", name: trimmed } : null);
  };

  const leaveCreateMode = () => {
    setCreating(false);
    setDraftName("");
    onChange(null);
  };

  if (creating) {
    return (
      <div className="space-y-2">
        <Label
          htmlFor="new_project_name"
          className="font-bold uppercase text-xs tracking-wider"
        >
          New Project Name
        </Label>
        {/* Stacked on a phone, side by side from sm up. Sharing one row at 390px
            left the input showing about ten characters, so a PM typing
            "Perry's - Cypress Wood - Bldg 2" could not see what they had typed.
            Caught in browser QA at 390x844, which is the viewport this tool
            actually runs in. */}
        <div className="flex flex-col sm:flex-row gap-2">
          {/* No autoFocus. This is a phone tool: focusing on mount throws up the
              keyboard and covers the half of the screen holding the video the PM
              just picked. They tap the field when they are ready. */}
          <Input
            id="new_project_name"
            name="new_project_name"
            // Off, not a real autocomplete token: a jobsite name matches no
            // standard field, and leaving it unset invites password managers to
            // offer to fill it.
            autoComplete="off"
            placeholder="e.g. Perry’s - Cypress Wood"
            value={draftName}
            onChange={(e) => {
              setDraftName(e.target.value);
              commitDraft(e.target.value);
            }}
            className="font-mono bg-background border-2 focus-visible:ring-0 focus-visible:border-primary rounded-none min-w-0 touch-manipulation"
            disabled={disabled}
            aria-describedby={
              duplicateOf ? "project-duplicate-warning" : undefined
            }
          />
          <Button
            type="button"
            variant="outline"
            onClick={leaveCreateMode}
            disabled={disabled}
            className="font-mono text-xs uppercase rounded-none shrink-0 touch-manipulation self-start sm:self-auto"
          >
            <ArrowLeft className="w-3 h-3 mr-2" aria-hidden="true" />
            Pick Existing
          </Button>
        </div>
        {/* A warning, never a block. Two real jobsites can share a name, so the
            PM is the one who decides. role="status" so it is announced without
            stealing focus mid-typing. */}
        {duplicateOf && (
          <p
            id="project-duplicate-warning"
            role="status"
            className="text-xs font-mono text-amber-600 dark:text-amber-500 flex items-start gap-1.5"
          >
            <AlertCircle
              className="w-3 h-3 shrink-0 mt-0.5"
              aria-hidden="true"
            />
            <span className="min-w-0">
              A project called “{duplicateOf.name}” already exists. Creating
              this makes a second one. If it is the same jobsite, pick the
              existing project instead.
            </span>
          </p>
        )}
      </div>
    );
  }

  return (
    <div className="space-y-2">
      <Label
        htmlFor="project-picker"
        className="font-bold uppercase text-xs tracking-wider"
      >
        Project <span className="text-destructive">*</span>
      </Label>

      {failed ? (
        // The picker is the only way to attach a project, and a project is
        // mandatory, so a failed list is a dead end rather than a degraded view.
        // It gets a retry instead of an empty dropdown that looks like "no
        // projects exist yet".
        <div className="border-2 border-destructive/50 bg-destructive/5 p-3 space-y-2">
          <p className="text-xs font-mono text-destructive flex items-start gap-1.5">
            <AlertCircle
              className="w-3 h-3 shrink-0 mt-0.5"
              aria-hidden="true"
            />
            {/* The next step, not just the problem. Jobsite cellular drops
                constantly, so "check your signal" is the actual fix far more
                often than anything server-side. */}
            <span className="min-w-0">
              Could not load the project list. Check your signal and try again.
            </span>
          </p>
          <RetryButton
            variant="outline"
            size="sm"
            // `isFetching`, NOT the `isRetryingAfterFailure` helper next
            // door, and the two are different questions. That helper answers
            // "may this panel unmount", which needs `isPending` because it is
            // about a query with NOTHING to show. This answers "is the button
            // working", and a query that already had data never returns to
            // pending, so a busy flag built on the helper says nothing on the
            // surface a PM is most likely to be looking at: a list that was
            // working a minute ago. Swapping to the helper here to save
            // re-renders was a correctness regression, caught by the review
            // bot and pinned by "says so even when the list had already
            // loaded once".
            isRetrying={isFetching}
            label="Retry"
            onRetry={() => void refetch()}
            className="font-mono text-xs uppercase rounded-none min-h-11 touch-manipulation"
          />
        </div>
      ) : (
        <Popover open={open} onOpenChange={setOpen}>
          <PopoverTrigger asChild>
            <Button
              id="project-picker"
              type="button"
              variant="outline"
              role="combobox"
              aria-expanded={open}
              disabled={disabled || isLoading}
              className="w-full justify-between font-mono border-2 rounded-none h-10 px-3 touch-manipulation"
            >
              {isLoading ? (
                <span className="flex items-center gap-2 text-muted-foreground">
                  <Loader2
                    className="w-3 h-3 animate-spin motion-reduce:animate-none"
                    aria-hidden="true"
                  />
                  Loading projects…
                </span>
              ) : (
                // min-w-0 + truncate so a long jobsite name ellipses instead of
                // pushing the chevron off the edge of a phone screen.
                <span
                  className={cn(
                    "flex flex-col min-w-0 text-left",
                    !value && "text-muted-foreground",
                  )}
                >
                  {/* Truncated INDEPENDENTLY of the detail below. Appending the
                      detail inside this span put both under one truncation, so
                      on a long jobsite name the part that says WHICH one it is
                      became the part that got cut off. Raised by a review bot. */}
                  <span className="truncate">
                    {value?.name ?? "Select a project"}
                  </span>
                  {/* THE DETAIL SURVIVES THE SELECTION, and leaving it out was
                      the gap a review found. The dropdown closes once a jobsite
                      is chosen, so without this the form sitting in front of
                      Generate reads just "Perry's" again and the PM has no way
                      to check WHICH one is about to receive the walkthrough.
                      That is the moment the card is really about: the choice is
                      confirmable right up until it is submitted. */}
                  {value?.kind === "existing" &&
                    disambiguators.get(value.id) && (
                      <span className="truncate text-xs text-muted-foreground">
                        Added {disambiguators.get(value.id)}
                      </span>
                    )}
                </span>
              )}
              <ChevronsUpDown
                className="ml-2 h-4 w-4 shrink-0 opacity-50"
                aria-hidden="true"
              />
            </Button>
          </PopoverTrigger>
          <PopoverContent
            className="p-0 rounded-none border-2 w-[var(--radix-popover-trigger-width)]"
            align="start"
          >
            <Command>
              <CommandInput
                placeholder="Search projects…"
                className="font-mono touch-manipulation"
              />
              <CommandList>
                {/* One message element, two wordings, and it works now only
                    because "New Project" moved out of this list (see below).
                    cmdk mounts CommandEmpty when the filtered item count is
                    zero. While the action lived in here it always matched an
                    empty search, the count was never zero on a fresh database,
                    and the first wording was unreachable code.

                    Wrapped in a live region because CommandEmpty mounts and
                    unmounts with the condition, and an aria-live attribute on
                    an element that appears together with its content announces
                    unreliably. The wrapper mounts with the popover and stays.
                    No role on it: it is a bare div inside CommandList's
                    role="listbox", which is not strictly legal, but aria-live
                    is a global attribute so role="presentation" would be
                    dropped by ARIA conflict resolution rather than fix it, and
                    cmdk's own list-sizer div sits there unroled too. */}
                <div aria-live="polite">
                  <CommandEmpty className="py-4 px-3 text-xs font-mono text-muted-foreground">
                    {projects.length === 0
                      ? "No projects yet. Create the first one below."
                      : "No project matches that search."}
                  </CommandEmpty>
                </div>
                {projects.length > 0 && (
                  <CommandGroup>
                    {projects.map((project) => (
                      <CommandItem
                        key={project.id}
                        // Keyed on id, searched on name. Names are not unique, so
                        // cmdk's default value-is-the-label behaviour would make
                        // two same-named projects unselectable apart.
                        value={`${project.name} ${project.id}`}
                        onSelect={() => {
                          onChange({
                            kind: "existing",
                            id: project.id,
                            name: project.name,
                          });
                          setOpen(false);
                        }}
                        // touch-manipulation like every other tap target in
                        // this control: these rows are the most-tapped thing in
                        // the picker and were the only ones without it, so they
                        // alone carried the ~300ms double-tap-zoom delay.
                        className="font-mono text-sm rounded-none touch-manipulation"
                      >
                        <Check
                          className={cn(
                            "mr-2 h-4 w-4 shrink-0",
                            value?.kind === "existing" &&
                              value.id === project.id
                              ? "opacity-100"
                              : "opacity-0",
                          )}
                          aria-hidden="true"
                        />
                        <span className="flex flex-col min-w-0 text-left">
                          <span className="truncate">{project.name}</span>
                          {disambiguators.get(project.id) && (
                            /* Only on the rows that collide. On every row this
                               would be noise in the control a PM uses most, and
                               vertical space on a 390px screen.

                               The COUNT is here as well as the moment because
                               it is a second axis: two jobsites added at the
                               same moment can still differ by how much is filed
                               under them. */
                            <span className="text-xs text-muted-foreground">
                              Added {disambiguators.get(project.id)} (
                              {project.report_count}{" "}
                              {project.report_count === 1
                                ? "report"
                                : "reports"}
                              )
                            </span>
                          )}
                        </span>
                      </CommandItem>
                    ))}
                  </CommandGroup>
                )}
              </CommandList>
            </Command>
            {/* Deliberately OUTSIDE the Command list, and this is the fix for
                three separate defects rather than a style preference.

                Creating a project is an action, not one of the jobsites you can
                search, and modelling it as a cmdk item made it behave like one:

                  1. Any search that matched no jobsite filtered it out too, so
                     the only way forward vanished at exactly the moment the PM
                     needed it (searched for their site, it is not there).
                  2. Because it always matched an EMPTY search, cmdk's filtered
                     count was never zero, so CommandEmpty never mounted and the
                     empty-database wording above was dead code.
                  3. cmdk's forceMount fixes 1 but causes worse: an item with
                     forceMount skips `store.item()` registration entirely
                     (cmdk 1.1.1), so on a fresh database there were no
                     registered items, nothing was highlighted, and Enter
                     dispatches on the highlighted item, so Enter did nothing.

                A plain button in a footer has none of these. It is never
                filtered, never counted, and reachable with Tab from the search
                field. Keep it out of CommandList. */}
            <div className="border-t border-border p-1">
              <Button
                type="button"
                variant="ghost"
                onClick={() => {
                  setOpen(false);
                  setCreating(true);
                  onChange(null);
                }}
                // min-h-11 = 44px. This used to be the only thing holding the
                // floor here, because the Button default was 38px and even
                // `size="lg"` reached only 40. Every Button size carries the
                // floor now, so this token is redundant. It is kept on purpose:
                // `components/ui` is a vendored shadcn fork, and a re-vendor
                // resets the primitive while leaving this line standing.
                //
                // The cmdk rows this comment used to defer to are fixed in
                // ui/command.tsx. The trigger above is a Button carrying its
                // own `h-10`, and it reaches 44 because ui/button.tsx sets a
                // minimum rather than a height, so the call site no longer
                // wins.
                className="w-full justify-start gap-2 px-2 min-h-11 font-mono text-sm rounded-none font-bold touch-manipulation"
              >
                <Plus className="h-4 w-4 shrink-0" aria-hidden="true" />
                New Project
              </Button>
            </div>
          </PopoverContent>
        </Popover>
      )}
    </div>
  );
}
