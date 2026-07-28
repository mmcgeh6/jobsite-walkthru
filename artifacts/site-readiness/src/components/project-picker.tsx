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

  const {
    data: projects = [],
    isLoading,
    isError,
    refetch,
  } = useListProjects();

  // Names are not unique by design (several jobsites are called "Perry's"), so a
  // collision is legal and must not block. It is still worth surfacing, because
  // the far more common case is a PM about to create a second row for a site
  // that is already in the list.
  const duplicateOf = useMemo(() => {
    const trimmed = draftName.trim().toLowerCase();
    if (!trimmed) return null;
    return (
      projects.find((p) => p.name.trim().toLowerCase() === trimmed) ?? null
    );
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

      {isError ? (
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
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => refetch()}
            className="font-mono text-xs uppercase rounded-none touch-manipulation"
          >
            Retry
          </Button>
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
                    "truncate min-w-0 text-left",
                    !value && "text-muted-foreground",
                  )}
                >
                  {value?.name ?? "Select a project"}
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
                className="font-mono"
              />
              <CommandList>
                {/* Empty covers two different situations and says so: a fresh
                    database with no projects at all, and a search that matched
                    nothing. Both leave "New project" below as the way forward. */}
                <CommandEmpty className="py-4 px-3 text-xs font-mono text-muted-foreground">
                  {projects.length === 0
                    ? "No projects yet. Create the first one below."
                    : "No project matches that search."}
                </CommandEmpty>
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
                        className="font-mono text-sm rounded-none"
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
                        <span className="truncate min-w-0">{project.name}</span>
                      </CommandItem>
                    ))}
                  </CommandGroup>
                )}
                <CommandGroup className="border-t border-border">
                  <CommandItem
                    value="__new_project__"
                    onSelect={() => {
                      setOpen(false);
                      setCreating(true);
                      onChange(null);
                    }}
                    className="font-mono text-sm rounded-none font-bold touch-manipulation"
                  >
                    <Plus
                      className="mr-2 h-4 w-4 shrink-0"
                      aria-hidden="true"
                    />
                    New Project
                  </CommandItem>
                </CommandGroup>
              </CommandList>
            </Command>
          </PopoverContent>
        </Popover>
      )}
    </div>
  );
}
