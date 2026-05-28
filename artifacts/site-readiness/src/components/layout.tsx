import { ReactNode } from "react";
import { Link } from "wouter";
import { HardHat, Activity } from "lucide-react";
import { useGetReportStats } from "@workspace/api-client-react";
import { Badge } from "@/components/ui/badge";

export function Layout({ children }: { children: ReactNode }) {
  const { data: stats } = useGetReportStats();

  return (
    <div className="min-h-screen flex flex-col bg-background selection:bg-primary selection:text-primary-foreground">
      <header className="sticky top-0 z-50 w-full border-b border-border bg-card">
        <div className="container mx-auto px-4 md:px-8 h-16 flex items-center justify-between">
          <Link href="/" className="flex items-center gap-3 hover:opacity-80 transition-opacity">
            <div className="bg-primary text-primary-foreground p-2 flex items-center justify-center">
              <HardHat className="w-5 h-5" />
            </div>
            <div className="flex flex-col">
              <span className="font-bold text-sm tracking-widest uppercase leading-none">TEXAS METAL</span>
              <span className="text-xs text-muted-foreground font-mono leading-none mt-1">EQUIPMENT CO.</span>
            </div>
          </Link>
          
          <div className="flex items-center gap-4">
            {stats && (
              <div className="hidden md:flex items-center gap-4 text-xs font-mono border-l border-border pl-4">
                <div className="flex flex-col">
                  <span className="text-muted-foreground uppercase">Total Reports</span>
                  <span className="font-bold text-sm">{stats.total_reports}</span>
                </div>
                <div className="flex flex-col">
                  <span className="text-muted-foreground uppercase">Issues Found</span>
                  <span className="font-bold text-sm text-destructive">{stats.total_findings}</span>
                </div>
              </div>
            )}
            <div className="bg-secondary text-secondary-foreground text-xs font-mono px-3 py-1.5 flex items-center gap-2">
              <Activity className="w-3 h-3" />
              <span>SYS.ONLINE</span>
            </div>
          </div>
        </div>
      </header>
      
      <main className="flex-1 flex flex-col">
        {children}
      </main>
      
      <footer className="border-t border-border bg-card py-6 mt-12">
        <div className="container mx-auto px-4 md:px-8 flex flex-col md:flex-row items-center justify-between gap-4">
          <div className="flex items-center gap-2 text-xs font-mono text-muted-foreground">
            <HardHat className="w-4 h-4" />
            <span>&copy; {new Date().getFullYear()} TEXAS METAL EQUIPMENT CO.</span>
          </div>
          <div className="text-xs font-mono text-muted-foreground">
            SITE READINESS REPORT TOOL V1.0.0
          </div>
        </div>
      </footer>
    </div>
  );
}
