/**
 * Somewhere for a half-finished edit to survive leaving the page.
 *
 * The beforeunload guard already covers closing the tab and pull-to-refresh. It
 * cannot cover the two ways a draft actually disappears in this app, because
 * neither is a page unload:
 *
 *  - Tapping "Back to Dashboard". wouter routes in-process and exposes no
 *    navigation block hook, so the component simply unmounts with the draft in
 *    its useState.
 *  - The session expiring. App.tsx invalidates /auth/me on a mutation error and
 *    lib/auth.tsx then redirects to /login, unmounting the page underneath an
 *    open editor. That path made the error copy ("Your changes are still here")
 *    a lie on the one occasion the text really was destroyed.
 *
 * sessionStorage rather than localStorage: this is per-tab, dies with the tab,
 * and never leaks one person's half-written words into another session on a
 * shared phone. Jobsite text is client content.
 */

const PREFIX = "tme.report-draft";

/** Where one section's draft lives. Stable across mounts, unique per section. */
export function draftKey(reportId: number, section: string): string {
  return `${PREFIX}:${reportId}:${section}`;
}

/**
 * Every call is wrapped, and that is not defensive padding.
 *
 * sessionStorage throws for real reasons a phone hits: Safari in private mode
 * historically threw on every write, and a full quota throws QuotaExceededError.
 * A report page that white-screens because a draft could not be cached would be
 * a far worse bug than the one this module exists to fix.
 */
function safely<T>(work: () => T, fallback: T): T {
  try {
    return work();
  } catch {
    return fallback;
  }
}

export function readDraft<T>(key: string): T | null {
  return safely(() => {
    const raw = window.sessionStorage.getItem(key);
    if (raw === null) return null;
    return JSON.parse(raw) as T;
  }, null);
}

/**
 * Takes the ALREADY serialised draft, rather than serialising here.
 *
 * The caller has to serialise anyway to use the result as an effect dependency:
 * a draft object gets a new identity on every render, so depending on the value
 * itself would write to storage on every keystroke of every other field too.
 */
export function writeDraft(key: string, serialized: string): void {
  safely(() => window.sessionStorage.setItem(key, serialized), undefined);
}

export function clearDraft(key: string): void {
  safely(() => window.sessionStorage.removeItem(key), undefined);
}

/** Whether a section has work waiting, without deserialising it. */
export function hasDraft(key: string): boolean {
  return safely(() => window.sessionStorage.getItem(key) !== null, false);
}
