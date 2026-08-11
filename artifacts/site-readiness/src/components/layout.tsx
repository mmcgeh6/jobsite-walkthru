import { ReactNode } from "react";
import { Link } from "wouter";
import { HardHat, Activity, LogOut, Loader2, User } from "lucide-react";
import { useGetReportStats } from "@workspace/api-client-react";
import { Button } from "@/components/ui/button";
import { useCurrentUser, useLogoutAction } from "@/lib/auth";

export function Layout({ children }: { children: ReactNode }) {
  const { data: stats } = useGetReportStats();
  const user = useCurrentUser();
  const { logout, isPending: isLoggingOut } = useLogoutAction();

  return (
    <div className="min-h-screen flex flex-col bg-background selection:bg-primary selection:text-primary-foreground">
      <header className="sticky top-0 z-50 w-full border-b border-border bg-card">
        <div className="container mx-auto px-4 md:px-8 h-16 flex items-center justify-between">
          <Link
            href="/"
            // The only persistent way back to the dashboard, on every screen,
            // and it is a Link rather than a Button so the shared 44px floor
            // does not reach it. It rendered 36px next to a Sign Out button
            // that is 44. The header is `h-16`, so there is room.
            className="flex min-h-11 items-center gap-3 hover:opacity-80 transition-opacity"
          >
            <div className="bg-primary text-primary-foreground p-2 flex items-center justify-center">
              <HardHat className="w-5 h-5" />
            </div>
            <div className="flex flex-col">
              <span className="font-bold text-sm tracking-widest uppercase leading-none">
                TEXAS METAL
              </span>
              <span className="text-xs text-muted-foreground font-mono leading-none mt-1">
                EQUIPMENT CO.
              </span>
            </div>
          </Link>

          <div className="flex items-center gap-4">
            {stats && (
              <div className="hidden md:flex items-center gap-4 text-xs font-mono border-l border-border pl-4">
                <div className="flex flex-col">
                  <span className="text-muted-foreground uppercase">
                    Total Reports
                  </span>
                  <span className="font-bold text-sm">
                    {stats.total_reports}
                  </span>
                </div>
                <div className="flex flex-col">
                  <span className="text-muted-foreground uppercase">
                    Issues Found
                  </span>
                  <span className="font-bold text-sm text-destructive">
                    {stats.total_findings}
                  </span>
                </div>
              </div>
            )}
            <div className="hidden sm:flex bg-secondary text-secondary-foreground text-xs font-mono px-3 py-1.5 items-center gap-2">
              <Activity className="w-3 h-3" />
              <span>SYS.ONLINE</span>
            </div>
            {user && (
              <div className="flex items-center gap-2 border-l border-border pl-2 md:pl-4 min-w-0">
                <span
                  className="hidden md:flex items-center gap-1.5 text-xs font-mono text-muted-foreground max-w-[10rem] min-w-0"
                  title={`${user.name} · ${user.email}`}
                >
                  <User className="w-3 h-3 shrink-0" aria-hidden="true" />
                  <span className="truncate">{user.name}</span>
                </span>
                <Button
                  variant="outline"
                  size="sm"
                  onClick={logout}
                  disabled={isLoggingOut}
                  aria-label="Sign out"
                  className="font-mono text-xs uppercase rounded-none border-2 touch-manipulation"
                >
                  {isLoggingOut ? (
                    <Loader2
                      className="w-3 h-3 md:mr-2 animate-spin"
                      aria-hidden="true"
                    />
                  ) : (
                    <LogOut className="w-3 h-3 md:mr-2" aria-hidden="true" />
                  )}
                  <span className="hidden md:inline">
                    {isLoggingOut ? "Signing out…" : "Sign Out"}
                  </span>
                </Button>
              </div>
            )}
          </div>
        </div>
      </header>

      <main className="flex-1 flex flex-col">{children}</main>

      <footer className="border-t border-border bg-card py-6 mt-12">
        <div className="container mx-auto px-4 md:px-8 flex flex-col md:flex-row items-center justify-between gap-4">
          <div className="flex items-center gap-2 text-xs font-mono text-muted-foreground">
            <HardHat className="w-4 h-4" />
            <span>
              &copy; {new Date().getFullYear()} TEXAS METAL EQUIPMENT CO.
            </span>
          </div>
          <div className="text-xs font-mono text-muted-foreground">
            SITE READINESS REPORT TOOL V1.0.0
          </div>
        </div>
      </footer>
    </div>
  );
}
