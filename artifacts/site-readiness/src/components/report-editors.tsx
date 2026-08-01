import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { useQueryClient } from "@tanstack/react-query";
import {
  usePatchReport,
  usePatchFinding,
  getGetReportQueryKey,
  type Finding,
  type FindingStatus,
  type FindingUpdateInput,
  type Report,
} from "@workspace/api-client-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Loader2, Pencil, Plus, Trash2 } from "lucide-react";
import {
  actionItemsSaveState,
  FIELD_LIMITS,
  findingDraftFrom,
  findingSaveState,
  reportDetailsSaveState,
  summarySaveState,
  type FindingDraft,
  type ReportDetailsDraft,
  type SaveState,
} from "@/lib/report-editing";

// The edit surface for a report, one section at a time.
//
// Deliberately NOT a single "edit mode" over the whole page with one Save. Each
// section here maps to exactly one PATCH, so a save is atomic and carries its
// own loading, error and success state. A page-wide Save would fan out to one
// report call plus one call per changed finding, and there is no honest way to
// report "three of those five landed" in a single button.
//
// It is also the shape the next card needs: an "Add finding" control belongs
// beside the findings heading, not inside a global form.

const STATUS_OPTIONS: FindingStatus[] = [
  "NOT READY",
  "PARTIALLY READY",
  "COMPLETE",
];

/**
 * Move focus with the section as it flips between reading and editing.
 *
 * Without this the click that opens an editor destroys the button it was made
 * on, and focus falls back to <body>. A keyboard or screen reader user is then
 * dropped at the top of the document and has to tab all the way back to the
 * form they just opened; closing it strands them again. Nothing about that is
 * visible while clicking with a mouse, which is why it survives review.
 */
function useSectionFocus(editing: boolean) {
  const firstFieldRef = useRef<HTMLElement | null>(null);
  const editButtonRef = useRef<HTMLButtonElement | null>(null);
  const wasEditing = useRef(editing);

  useEffect(() => {
    if (editing !== wasEditing.current) {
      // Only on the transition. Focusing on every render would steal the caret
      // back to the first field on every keystroke in any other one.
      (editing ? firstFieldRef.current : editButtonRef.current)?.focus();
      wasEditing.current = editing;
    }
  }, [editing]);

  return { firstFieldRef, editButtonRef };
}

/**
 * Ask the browser to confirm before discarding an editor with real changes in
 * it.
 *
 * This is a phone tool used outdoors: an accidental pull-to-refresh or a
 * swipe-closed tab is a normal way to lose a paragraph that took two minutes to
 * type on a jobsite. It cannot catch in-app navigation, because wouter routes
 * without a page unload; that gap is recorded on the card rather than papered
 * over here.
 */
function useUnsavedChangesWarning(dirty: boolean) {
  useEffect(() => {
    if (!dirty) return;
    const onBeforeUnload = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      // Assigning returnValue is what still triggers the prompt in Safari,
      // which is most of the fleet here. preventDefault alone is enough in
      // Chrome and Firefox.
      event.returnValue = "";
    };
    window.addEventListener("beforeunload", onBeforeUnload);
    return () => window.removeEventListener("beforeunload", onBeforeUnload);
  }, [dirty]);
}

/**
 * The button row every editor ends with, plus the two things that are easy to
 * leave out and expensive to leave out.
 *
 * One: a disabled Save always states WHY it is disabled, in text, next to it.
 * Two: the error from a failed save is shown inline and the draft is kept, so a
 * PM who loses connectivity on a jobsite does not also lose the paragraph they
 * just typed.
 */
function EditorActions({
  save,
  isPending,
  isError,
  onSave,
  onCancel,
  label,
}: {
  save: SaveState<unknown>;
  isPending: boolean;
  isError: boolean;
  onSave: () => void;
  onCancel: () => void;
  label: string;
}) {
  const reasonId = useId();
  const blocked = save.kind === "blocked";

  return (
    <div className="mt-4 space-y-2">
      {isError && (
        <p
          role="alert"
          className="text-sm font-medium text-destructive border-2 border-destructive bg-destructive/10 p-3"
        >
          That did not save. Your changes are still here, so you can try again.
        </p>
      )}
      {/* Rendered whenever Save is unavailable, and tied to the button with
          aria-describedby so a screen reader gets the reason too rather than
          just "button, dimmed". */}
      {blocked && !isPending && (
        <p id={reasonId} className="text-xs text-muted-foreground font-mono">
          {save.reason}
        </p>
      )}
      <div className="flex flex-col sm:flex-row gap-2">
        <Button
          type="button"
          onClick={onSave}
          disabled={blocked || isPending}
          aria-describedby={blocked && !isPending ? reasonId : undefined}
          className="rounded-none font-bold uppercase tracking-wider min-h-11 touch-manipulation"
        >
          {isPending && (
            <Loader2
              className="w-4 h-4 mr-2 animate-spin motion-reduce:animate-none"
              aria-hidden="true"
            />
          )}
          {isPending ? "Saving…" : `Save ${label}`}
        </Button>
        <Button
          type="button"
          variant="outline"
          onClick={onCancel}
          disabled={isPending}
          className="rounded-none font-bold uppercase tracking-wider min-h-11 touch-manipulation"
        >
          Cancel
        </Button>
      </div>
    </div>
  );
}

/** The pencil affordance that turns a read-only section into a form. */
function EditButton({
  onClick,
  label,
  buttonRef,
}: {
  onClick: () => void;
  label: string;
  buttonRef?: React.Ref<HTMLButtonElement>;
}) {
  return (
    <Button
      type="button"
      ref={buttonRef}
      variant="ghost"
      size="sm"
      onClick={onClick}
      // The visible word is "Edit"; the accessible name says what. Half a dozen
      // identical "Edit" buttons on one page are useless in a screen reader's
      // element list.
      //
      // aria-label rather than a visible word plus an sr-only span. That
      // composition looked right and produced "Editthe executive summary": the
      // accessible name is built by concatenating text nodes, and the space
      // between them did not survive. It still satisfies WCAG's label-in-name
      // rule, because the name starts with the visible "Edit".
      aria-label={`Edit ${label}`}
      // min-h-11/min-w-11: 44px, the smallest reliable touch target. This is a
      // field tool used one-handed on a phone, and jsdom cannot check it, so
      // scripts/mobile-gate.mjs measures it in a real browser.
      //
      // touch-manipulation drops the ~300ms double-tap-to-zoom wait that mobile
      // Safari otherwise puts in front of every tap.
      className="rounded-none font-mono text-xs uppercase min-h-11 min-w-11 touch-manipulation"
    >
      <Pencil className="w-3.5 h-3.5 mr-1.5" aria-hidden="true" />
      Edit
    </Button>
  );
}

/**
 * Wraps the report-level PATCH so the three report editors share one cache
 * policy.
 *
 * The response body is the whole report, so it is written straight into the
 * detail query rather than invalidated. Invalidating would refetch and, for the
 * length of that request, show the PM the value they just replaced.
 */
function useReportEdit(reportId: number, onSaved: () => void) {
  const queryClient = useQueryClient();
  return usePatchReport({
    mutation: {
      onSuccess: (updated: Report) => {
        queryClient.setQueryData(getGetReportQueryKey(reportId), updated);
        onSaved();
      },
    },
  });
}

export function SummaryEditor({ report }: { report: Report }) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(report.summary);
  const fieldId = useId();
  const { firstFieldRef, editButtonRef } = useSectionFocus(editing);
  const { mutate, isPending, isError, reset } = useReportEdit(report.id, () =>
    setEditing(false),
  );

  const open = () => {
    setDraft(report.summary);
    reset();
    setEditing(true);
  };

  const save = summarySaveState(report, draft);
  useUnsavedChangesWarning(editing && save.kind === "ready");

  if (!editing) {
    return (
      <div className="space-y-3">
        {/* break-words as well as pre-wrap: the text is model-generated from a
            spoken walkthrough and can contain a long unbroken token (a part
            number, a URL) that pre-wrap alone will push past a 390px screen. */}
        <p className="text-sm leading-relaxed whitespace-pre-wrap break-words">
          {report.summary}
        </p>
        <EditButton
          onClick={open}
          label="the executive summary"
          buttonRef={editButtonRef}
        />
      </div>
    );
  }

  return (
    <div>
      <Label htmlFor={fieldId} className="sr-only">
        Executive summary
      </Label>
      <Textarea
        id={fieldId}
        ref={firstFieldRef as React.Ref<HTMLTextAreaElement>}
        value={draft}
        onChange={(e) => setDraft(e.target.value)}
        rows={8}
        maxLength={FIELD_LIMITS.summary}
        disabled={isPending}
        className="rounded-none text-base"
      />
      <EditorActions
        save={save}
        isPending={isPending}
        isError={isError}
        onCancel={() => setEditing(false)}
        onSave={() => {
          if (save.kind !== "ready") return;
          mutate({ reportId: report.id, data: save.patch });
        }}
        label="summary"
      />
    </div>
  );
}

export function ActionItemsEditor({ report }: { report: Report }) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState<string[]>(report.action_items_for_gc);
  const { firstFieldRef, editButtonRef } = useSectionFocus(editing);
  const { mutate, isPending, isError, reset } = useReportEdit(report.id, () =>
    setEditing(false),
  );

  const open = () => {
    setDraft(report.action_items_for_gc);
    reset();
    setEditing(true);
  };

  const save = actionItemsSaveState(report, draft);
  useUnsavedChangesWarning(editing && save.kind === "ready");

  if (!editing) {
    return (
      <div className="space-y-4">
        {report.action_items_for_gc.length === 0 ? (
          <p className="text-sm text-muted-foreground font-mono uppercase">
            No action items recorded.
          </p>
        ) : (
          <ul className="space-y-3">
            {report.action_items_for_gc.map((item, idx) => (
              <li key={idx} className="flex gap-3 text-sm">
                <div
                  className="mt-0.5 w-4 h-4 border-2 border-primary flex-shrink-0"
                  aria-hidden="true"
                />
                <span className="font-medium min-w-0 break-words">{item}</span>
              </li>
            ))}
          </ul>
        )}
        <EditButton
          onClick={open}
          label="the action items"
          buttonRef={editButtonRef}
        />
      </div>
    );
  }

  const updateAt = (idx: number, value: string) =>
    setDraft((items) => items.map((item, i) => (i === idx ? value : item)));

  return (
    <div>
      <ul className="space-y-2">
        {draft.map((item, idx) => (
          // Index as key, and it is correct here rather than lazy: these are
          // bare strings with no identity of their own, and the list is
          // reordered only by removal, which React reconciles fine because the
          // inputs below are controlled by the same state.
          <li key={idx} className="flex items-start gap-2">
            <Label htmlFor={`action-item-${idx}`} className="sr-only">
              Action item {idx + 1}
            </Label>
            <Input
              id={`action-item-${idx}`}
              ref={
                idx === 0
                  ? (firstFieldRef as React.Ref<HTMLInputElement>)
                  : undefined
              }
              value={item}
              onChange={(e) => updateAt(idx, e.target.value)}
              maxLength={FIELD_LIMITS.actionItem}
              disabled={isPending}
              // Jobsite prose, not a form field a browser has ever seen before.
              // Without this, Chrome offers the PM their own postal address.
              autoComplete="off"
              className="rounded-none text-base min-h-11"
            />
            <Button
              type="button"
              variant="ghost"
              size="icon"
              disabled={isPending}
              onClick={() =>
                setDraft((items) => items.filter((_, i) => i !== idx))
              }
              // aria-label rather than an sr-only child, for the same reason
              // EditButton uses one: the name is built by concatenation and the
              // spacing between nodes is not something to rely on.
              aria-label={`Remove action item ${idx + 1}`}
              className="rounded-none min-h-11 min-w-11 shrink-0 touch-manipulation"
            >
              <Trash2 className="w-4 h-4" aria-hidden="true" />
            </Button>
          </li>
        ))}
      </ul>
      <Button
        type="button"
        variant="outline"
        disabled={isPending}
        onClick={() => setDraft((items) => [...items, ""])}
        className="mt-3 rounded-none font-mono text-xs uppercase min-h-11 touch-manipulation"
      >
        <Plus className="w-3.5 h-3.5 mr-1.5" aria-hidden="true" />
        Add action item
      </Button>
      <EditorActions
        save={save}
        isPending={isPending}
        isError={isError}
        onCancel={() => setEditing(false)}
        onSave={() => {
          if (save.kind !== "ready") return;
          mutate({ reportId: report.id, data: save.patch });
        }}
        label="action items"
      />
    </div>
  );
}

export function ReportDetailsEditor({ report }: { report: Report }) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState<ReportDetailsDraft>({
    overallStatus: report.overall_status,
    walkthroughDate: report.walkthrough_date ?? "",
  });
  const dateId = useId();
  const statusId = useId();
  const { firstFieldRef, editButtonRef } = useSectionFocus(editing);
  const { mutate, isPending, isError, reset } = useReportEdit(report.id, () =>
    setEditing(false),
  );

  const open = () => {
    setDraft({
      overallStatus: report.overall_status,
      walkthroughDate: report.walkthrough_date ?? "",
    });
    reset();
    setEditing(true);
  };

  const save = reportDetailsSaveState(report, draft);
  useUnsavedChangesWarning(editing && save.kind === "ready");

  if (!editing) {
    return (
      <EditButton
        onClick={open}
        label="the overall status and date"
        buttonRef={editButtonRef}
      />
    );
  }

  return (
    <div className="space-y-4">
      <div className="space-y-1.5">
        <Label htmlFor={statusId} className="text-xs uppercase">
          Overall status
        </Label>
        <Select
          value={draft.overallStatus}
          disabled={isPending}
          onValueChange={(value) =>
            setDraft((d) => ({ ...d, overallStatus: value as FindingStatus }))
          }
        >
          <SelectTrigger
            id={statusId}
            ref={firstFieldRef as React.Ref<HTMLButtonElement>}
            className="rounded-none min-h-11 touch-manipulation"
          >
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {STATUS_OPTIONS.map((status) => (
              <SelectItem key={status} value={status}>
                {status}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>
      <div className="space-y-1.5">
        <Label htmlFor={dateId} className="text-xs uppercase">
          Walkthrough date
        </Label>
        <Input
          id={dateId}
          value={draft.walkthroughDate}
          onChange={(e) =>
            setDraft((d) => ({ ...d, walkthroughDate: e.target.value }))
          }
          maxLength={FIELD_LIMITS.walkthroughDate}
          disabled={isPending}
          autoComplete="off"
          // Shows the shape rather than restating the empty state. "Not
          // recorded" told the PM what they could already see.
          placeholder="e.g. January 15, 2026"
          className="rounded-none text-base min-h-11"
        />
        {/* Free text, not a date picker, and that is on purpose: the model
            transcribes whatever the PM said out loud, which is not always a
            date a picker can express. */}
        <p className="text-xs text-muted-foreground">
          As spoken in the walkthrough. Leave empty if none was given.
        </p>
      </div>
      <EditorActions
        save={save}
        isPending={isPending}
        isError={isError}
        onCancel={() => setEditing(false)}
        onSave={() => {
          if (save.kind !== "ready") return;
          mutate({ reportId: report.id, data: save.patch });
        }}
        label="details"
      />
    </div>
  );
}

export function FindingEditor({
  report,
  finding,
  children,
}: {
  report: Report;
  finding: Finding;
  /** The read-only rendering, shown whenever this finding is not being edited. */
  children: ReactNode;
}) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState<FindingDraft>(() =>
    findingDraftFrom(finding),
  );
  const titleId = useId();
  const locationId = useId();
  const tradeId = useId();
  const descriptionId = useId();
  const statusId = useId();
  const { firstFieldRef, editButtonRef } = useSectionFocus(editing);

  const queryClient = useQueryClient();
  const { mutate, isPending, isError, reset } = usePatchFinding({
    mutation: {
      onSuccess: (updated: Report) => {
        queryClient.setQueryData(getGetReportQueryKey(report.id), updated);
        setEditing(false);
      },
    },
  });

  // Keeps the draft honest when the finding changes underneath a closed
  // editor, which happens on every successful save of any other section: the
  // whole report is replaced in the cache, so this component gets a new
  // `finding` object. Without this, opening the editor afterwards would show
  // the values from whenever this component first mounted.
  useEffect(() => {
    if (!editing) setDraft(findingDraftFrom(finding));
  }, [finding, editing]);

  const save = findingSaveState(finding, draft);
  useUnsavedChangesWarning(editing && save.kind === "ready");

  if (!editing) {
    return (
      <>
        {children}
        <div className="px-5 md:px-6 pb-5">
          <EditButton
            buttonRef={editButtonRef}
            onClick={() => {
              setDraft(findingDraftFrom(finding));
              reset();
              setEditing(true);
            }}
            label={`finding ${finding.display_order}, ${finding.title}`}
          />
        </div>
      </>
    );
  }

  const set = (patch: Partial<FindingDraft>) =>
    setDraft((d) => ({ ...d, ...patch }));

  return (
    <div className="p-5 md:p-6 space-y-4">
      <p className="font-mono text-xs uppercase text-muted-foreground">
        Editing finding #{finding.display_order} at {finding.timestamp}
      </p>
      <div className="space-y-1.5">
        <Label htmlFor={titleId} className="text-xs uppercase">
          Title
        </Label>
        <Input
          id={titleId}
          ref={firstFieldRef as React.Ref<HTMLInputElement>}
          value={draft.title}
          onChange={(e) => set({ title: e.target.value })}
          maxLength={FIELD_LIMITS.title}
          disabled={isPending}
          autoComplete="off"
          className="rounded-none text-base min-h-11"
        />
      </div>
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
        <div className="space-y-1.5">
          <Label htmlFor={locationId} className="text-xs uppercase">
            Location
          </Label>
          <Input
            id={locationId}
            value={draft.location}
            onChange={(e) => set({ location: e.target.value })}
            maxLength={FIELD_LIMITS.location}
            disabled={isPending}
            autoComplete="off"
            className="rounded-none text-base min-h-11"
          />
        </div>
        <div className="space-y-1.5">
          <Label htmlFor={tradeId} className="text-xs uppercase">
            Trade
          </Label>
          <Input
            id={tradeId}
            value={draft.trade}
            onChange={(e) => set({ trade: e.target.value })}
            maxLength={FIELD_LIMITS.trade}
            disabled={isPending}
            autoComplete="off"
            placeholder="e.g. Concrete"
            className="rounded-none text-base min-h-11"
          />
        </div>
      </div>
      <div className="space-y-1.5">
        <Label htmlFor={statusId} className="text-xs uppercase">
          Status
        </Label>
        <Select
          value={draft.status}
          disabled={isPending}
          onValueChange={(value) => set({ status: value as FindingStatus })}
        >
          <SelectTrigger
            id={statusId}
            className="rounded-none min-h-11 touch-manipulation"
          >
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {STATUS_OPTIONS.map((status) => (
              <SelectItem key={status} value={status}>
                {status}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>
      <div className="space-y-1.5">
        <Label htmlFor={descriptionId} className="text-xs uppercase">
          Deficiency
        </Label>
        <Textarea
          id={descriptionId}
          value={draft.description}
          onChange={(e) => set({ description: e.target.value })}
          rows={5}
          maxLength={FIELD_LIMITS.description}
          disabled={isPending}
          className="rounded-none text-base"
        />
      </div>
      <EditorActions
        save={save}
        isPending={isPending}
        isError={isError}
        onCancel={() => setEditing(false)}
        onSave={() => {
          if (save.kind !== "ready") return;
          mutate({
            reportId: report.id,
            findingId: finding.id,
            data: save.patch as FindingUpdateInput,
          });
        }}
        label="finding"
      />
    </div>
  );
}
