import { ReactNode } from "react";
import { Redirect, useLocation } from "wouter";
import { useQueryClient } from "@tanstack/react-query";
import {
  useGetCurrentUser,
  useLogout,
  getGetCurrentUserQueryKey,
} from "@workspace/api-client-react";
import { Spinner } from "@/components/ui/spinner";

// Keep the session probe from thrashing: no retry on a 401 (that is the normal
// "not logged in" answer, not a transient failure) and a short stale window so
// navigating between pages does not refetch on every mount. queryKey is passed
// explicitly because the generated options type requires it.
export const AUTH_QUERY_OPTIONS = {
  query: {
    queryKey: getGetCurrentUserQueryKey(),
    retry: false,
    staleTime: 60 * 1000,
  },
} as const;

/** True for an unauthorized (401) API error, whatever the concrete error type. */
export function isUnauthorized(error: unknown): boolean {
  return (error as { status?: number } | null)?.status === 401;
}

function FullPageSpinner() {
  return (
    <div
      role="status"
      aria-live="polite"
      className="min-h-screen flex items-center justify-center bg-background"
    >
      <Spinner className="w-8 h-8 text-primary" aria-hidden="true" />
      <span className="sr-only">Checking your session…</span>
    </div>
  );
}

/**
 * Gate for authenticated pages. Probes /auth/me: while it resolves, shows a
 * full-page spinner; on 401 (or any error / no user) redirects to /login;
 * otherwise renders the protected content. The report data queries underneath
 * rely on the same session cookie, so this is the single client-side gate.
 */
export function RequireAuth({ children }: { children: ReactNode }) {
  const { data, isLoading, isError } = useGetCurrentUser(AUTH_QUERY_OPTIONS);

  if (isLoading) return <FullPageSpinner />;
  if (isError || !data?.user) return <Redirect to="/login" />;
  return <>{children}</>;
}

/** The current user, or undefined when not loaded / not authenticated. */
export function useCurrentUser() {
  return useGetCurrentUser(AUTH_QUERY_OPTIONS).data?.user;
}

/**
 * Logout action: clears the server session, wipes the client query cache (so no
 * previous user's reports linger), and returns to the login screen.
 */
export function useLogoutAction() {
  const queryClient = useQueryClient();
  const [, navigate] = useLocation();
  const mutation = useLogout();

  const logout = () =>
    mutation.mutate(undefined, {
      onSettled: () => {
        queryClient.clear();
        navigate("/login");
      },
    });

  return { logout, isPending: mutation.isPending };
}
