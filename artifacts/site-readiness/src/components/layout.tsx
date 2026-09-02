import { ReactNode } from "react";
import { Link } from "wouter";
import { Activity, CircleHelp, LogOut, Loader2, User } from "lucide-react";
import { useGetReportStats } from "@workspace/api-client-react";
import { BrandMark, BrandPlate } from "@/components/brand-mark";
import { Button } from "@/components/ui/button";
import { LOGOUT_FAILED, useCurrentUser, useLogoutAction } from "@/lib/auth";

export function Layout({ children }: { children: ReactNode }) {
  const { data: stats } = useGetReportStats();
  const user = useCurrentUser();
  const {
    logout,
    isPending: isLoggingOut,
    failed: logoutFailed,
  } = useLogoutAction();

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
            //
            // The label is explicit because the visible text is a company name.
            // Without it, the app's only persistent way home announces itself
            // to a screen reader as "Texas Metal Equipment Co., link", which
            // says who but not where.
            aria-label="Texas Metal Equipment, dashboard"
            className="flex min-h-11 items-center gap-3 hover:opacity-80 transition-opacity focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2"
          >
            {/* The plate keeps its 36px box. Growing it to the 44px floor the
                Link already satisfies would change the header's rhythm for no
                gain, and the mark swap is meant to be the only visible change. */}
            <BrandPlate glyphSize={20} />
            <div className="flex flex-col">
              <span
                className="font-bold text-sm tracking-widest uppercase leading-none"
                translate="no"
              >
                TEXAS METAL
              </span>
              <span
                className="text-xs text-muted-foreground font-mono leading-none mt-1"
                translate="no"
              >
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
                {/* The guide, one tap from every screen. Same treatment as
                    Sign Out beside it, text hidden below md, so the phone
                    header gains one 44px target and nothing else moves. The
                    label is explicit because the visible text is two words
                    that do not say what the page is. */}
                <Button
                  asChild
                  variant="outline"
                  size="sm"
                  className="font-mono text-xs uppercase rounded-none border-2 touch-manipulation"
                >
                  <Link href="/how-to" aria-label="How to use this app">
                    <CircleHelp
                      className="w-3 h-3 md:mr-2"
                      aria-hidden="true"
                    />
                    <span className="hidden md:inline">How To</span>
                  </Link>
                </Button>
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => {
                    // The guard that replaces `disabled`, below.
                    if (isLoggingOut) return;
                    logout();
                  }}
                  // aria-disabled, NOT disabled, for the reason
                  // `delete-report.tsx` documents and PR #81 shipped twice
                  // anyway: a disabled element cannot hold focus, so disabling
                  // this under the finger that just pressed it drops focus to
                  // <body>. Signing out is also the one action here that ends
                  // with the page being replaced, so losing the place first is
                  // doubly disorienting.
                  aria-disabled={isLoggingOut}
                  aria-busy={isLoggingOut}
                  aria-label="Sign out"
                  className={`font-mono text-xs uppercase rounded-none border-2 touch-manipulation ${
                    isLoggingOut ? "pointer-events-none opacity-70" : ""
                  }`}
                >
                  {isLoggingOut ? (
                    <Loader2
                      className="w-3 h-3 md:mr-2 animate-spin motion-reduce:animate-none"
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
        {/*
          A SIGN OUT THAT FAILED HAS TO SAY SO, because the session is still
          live. The server row and the httpOnly cookie both survive a request
          that never arrived, so silently showing the sign in screen would be a
          false claim on a shared jobsite phone: the next person would reach the
          dashboard as the previous user. Mounted only on failure, and it is a
          polite live region rather than an alert because the person is not
          mid-task and nothing is lost.
        */}
        {logoutFailed && (
          <p
            role="status"
            data-logout-problem=""
            className="container mx-auto px-4 md:px-8 pb-2 text-xs font-mono text-destructive"
          >
            {LOGOUT_FAILED}
          </p>
        )}
      </header>

      <main className="flex-1 flex flex-col">{children}</main>

      <footer className="border-t border-border bg-card py-6 mt-12">
        <div className="container mx-auto px-4 md:px-8 flex flex-col md:flex-row items-center justify-between gap-4">
          <div className="flex items-center gap-2 text-xs font-mono text-muted-foreground">
            {/* No plate here: the mark inherits the muted foreground colour of
                the copyright line it belongs to, which is exactly what a mask
                buys. A plate would make a 16px black square compete with the
                header's. */}
            <BrandMark size={16} />
            <span>
              &copy; {new Date().getFullYear()}{" "}
              <span translate="no">TEXAS METAL EQUIPMENT CO.</span>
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
