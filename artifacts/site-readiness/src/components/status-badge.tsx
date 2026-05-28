import { Badge } from "@/components/ui/badge";
import { cn } from "@/lib/utils";
import { AlertTriangle, CheckCircle2, XCircle } from "lucide-react";

export function StatusBadge({ 
  status, 
  className 
}: { 
  status: "NOT READY" | "PARTIALLY READY" | "READY" | "NEEDS ATTENTION",
  className?: string
}) {
  if (status === "NOT READY") {
    return (
      <Badge variant="outline" className={cn("bg-red-100 text-red-800 border-red-300 font-mono font-bold uppercase tracking-wider py-1 px-2.5 gap-1.5", className)}>
        <XCircle className="w-3.5 h-3.5" />
        {status}
      </Badge>
    );
  }
  
  if (status === "NEEDS ATTENTION" || status === "PARTIALLY READY") {
    return (
      <Badge variant="outline" className={cn("bg-amber-100 text-amber-800 border-amber-300 font-mono font-bold uppercase tracking-wider py-1 px-2.5 gap-1.5", className)}>
        <AlertTriangle className="w-3.5 h-3.5" />
        {status}
      </Badge>
    );
  }
  
  if (status === "READY") {
    return (
      <Badge variant="outline" className={cn("bg-green-100 text-green-800 border-green-300 font-mono font-bold uppercase tracking-wider py-1 px-2.5 gap-1.5", className)}>
        <CheckCircle2 className="w-3.5 h-3.5" />
        {status}
      </Badge>
    );
  }
  
  return (
    <Badge variant="outline" className={cn("font-mono font-bold uppercase tracking-wider py-1 px-2.5", className)}>
      {status}
    </Badge>
  );
}
