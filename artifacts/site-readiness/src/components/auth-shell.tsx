import type { ReactNode } from "react";
import { BrandPlate } from "@/components/brand-mark";

/**
 * The chrome the signed-out screens share: brand, card, heading.
 *
 * It exists because there are now three of these screens and the chrome is the
 * part a reader has to trust. A password screen that does not look like the
 * one before it reads as a phishing page, which is the exact judgement this
 * product cannot afford to get wrong on a phone in a car park.
 *
 * The sign in page keeps its own copy rather than adopting this: its chrome
 * carries sign-in-only work (a session-ended reason, a focus target for it)
 * and folding that in here would put branches in a shell for one caller.
 */
export function AuthShell({
  title,
  subtitle,
  children,
}: {
  title: string;
  subtitle: string;
  children: ReactNode;
}) {
  return (
    <div className="min-h-screen flex flex-col items-center justify-center bg-background px-4 py-10 selection:bg-primary selection:text-primary-foreground">
      <div className="w-full max-w-sm">
        <div className="flex items-center gap-3 mb-8">
          <BrandPlate glyphSize={28} padding="p-2.5" />
          <div className="flex flex-col">
            <span
              className="font-bold text-base tracking-widest uppercase leading-none"
              translate="no"
            >
              Texas Metal
            </span>
            <span
              className="text-xs text-muted-foreground font-mono leading-none mt-1"
              translate="no"
            >
              Equipment Co.
            </span>
          </div>
        </div>

        <div className="border-2 border-primary/20 bg-card p-6 md:p-8">
          <div className="mb-6 border-l-4 border-primary pl-4">
            <h1 className="text-2xl font-bold tracking-tight uppercase text-pretty">
              {title}
            </h1>
            <p className="text-muted-foreground font-mono mt-1 uppercase text-xs">
              {subtitle}
            </p>
          </div>
          {children}
        </div>
      </div>
    </div>
  );
}
