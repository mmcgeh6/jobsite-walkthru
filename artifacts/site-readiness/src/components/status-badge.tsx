import type { ReactNode } from "react";
import { AlertTriangle, CheckCircle2, XCircle } from "lucide-react";
import type { FindingStatus } from "@workspace/api-client-react";
import { Badge } from "@/components/ui/badge";
import { cn } from "@/lib/utils";

// Typed from the generated client rather than from a hand-written union, so a
// change to openapi.yaml this component has not caught up with fails the build
// instead of silently rendering the neutral badge below. Findings and reports
// grade against the same three values now, so one type covers both callers.
type SiteStatus = FindingStatus;

// Colour is never the only signal: every entry carries its own icon and the
// label itself is always rendered. That matters on a jobsite, in sunlight, on a
// phone, to someone who may not tell red from amber.
const STATUS_STYLES: Record<
  SiteStatus,
  { className: string; icon: ReactNode }
> = {
  "NOT READY": {
    // Ryan asked for this one to jump out at the GC; it is the loudest of the three.
    className: "bg-red-100 text-red-800 border-red-300",
    icon: <XCircle className="w-3.5 h-3.5" aria-hidden="true" />,
  },
  "PARTIALLY READY": {
    className: "bg-amber-100 text-amber-800 border-amber-300",
    icon: <AlertTriangle className="w-3.5 h-3.5" aria-hidden="true" />,
  },
  COMPLETE: {
    className: "bg-green-100 text-green-800 border-green-300",
    icon: <CheckCircle2 className="w-3.5 h-3.5" aria-hidden="true" />,
  },
};

// No whitespace-nowrap here: the shared Badge already sets it, which is what
// keeps "PARTIALLY READY" on one line where it sits opposite the report id in a
// flex row no wider than a 390px phone.
const BASE_CLASSES =
  "font-mono font-bold uppercase tracking-wider py-1 px-2.5 gap-1.5";

export function StatusBadge({
  status,
  className,
}: {
  status: SiteStatus;
  className?: string;
}) {
  // This lookup can miss at runtime even though the type says it cannot. Render
  // a deploy: the migration rewrites stored values before the new bundle is
  // served, so a phone with the page already open is briefly an old client
  // reading new data. A neutral badge showing the raw value is a much better
  // failure than a blank space on a screen a PM is standing in front of, and it
  // is what will absorb the next taxonomy change too.
  const style = STATUS_STYLES[status];

  return (
    <Badge
      variant="outline"
      className={cn(BASE_CLASSES, style?.className, className)}
    >
      {style?.icon}
      {status}
    </Badge>
  );
}
