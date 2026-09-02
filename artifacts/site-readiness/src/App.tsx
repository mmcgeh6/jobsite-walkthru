import { Suspense, lazy } from "react";
import { Switch, Route, Router as WouterRouter } from "wouter";
import {
  QueryClient,
  QueryClientProvider,
  QueryCache,
  MutationCache,
} from "@tanstack/react-query";
import { getGetCurrentUserQueryKey } from "@workspace/api-client-react";
import { Toaster } from "@/components/ui/toaster";
import { TooltipProvider } from "@/components/ui/tooltip";
import NotFound from "@/pages/not-found";
import { Home } from "@/pages/home";
import { ReportDetail } from "@/pages/report-detail";
import { Login } from "@/pages/login";
import { RequireAuth, noteProbeAnswer, noteSessionConfirmed } from "@/lib/auth";
import { isUnauthorized, statusOf } from "@/lib/api-errors";
import { isSettledClientError, shouldRetryQuery } from "@/lib/query-retry";

// Lazy so the encoder plumbing stays out of the main bundle. See the route.
const CompressionLab = lazy(() => import("@/pages/compression-lab"));
// Lazy for its own reason: 13kB of static prose that most sessions never open,
// downloaded on jobsite signal by every project manager who signs in.
const HowTo = lazy(() =>
  import("@/pages/how-to").then((m) => ({ default: m.HowTo })),
);

// Login/logout own their 401s (a 401 from login is "wrong password", not an
// expired session), so a global handler must ignore them.
const AUTH_MUTATION_KEYS = new Set(["login", "logout"]);
const ME_QUERY_KEY = getGetCurrentUserQueryKey()[0];

/**
 * Exported so a test can read the policy this app actually runs with.
 *
 * The test harness in `src/test/utils.tsx` builds its OWN client with
 * `retry: false`, which is right for component tests and means no component
 * test can observe this default. A retry policy asserted through that harness
 * would be asserting the harness.
 */
export const queryClient = new QueryClient({
  // Without this the React Query default applies: three retries with
  // exponential backoff, so a dead report link showed a loading bar for 7.1
  // seconds and asked a 404 endpoint four times: the first request plus three
  // retries. See lib/query-retry.ts.
  defaultOptions: { queries: { retry: shouldRetryQuery } },
  // A 401 from any report query/mutation means the session lapsed while the
  // app was open. Re-fetch /auth/me; it will 401 too, flip the guard, and
  // bounce the user to /login.
  //
  // THE /auth/me QUERY ITSELF IS HANDLED, NOT SKIPPED, and skipping it was a
  // real bug rather than an omission. React Query KEEPS the previous `data`
  // when a refetch errors, so after the probe 401s the cache still holds the
  // old user. `RequireAuth` sees the 401 and sends them to /login; `login.tsx`
  // reads only `data` from the same query, finds that retained user, and sends
  // them straight back. The two guards disagree for ever and the screen
  // flickers between them. Writing the negative fact into the cache is what
  // makes both of them read the same thing.
  queryCache: new QueryCache({
    onSuccess: (data, query) => {
      // Every confirmed answer about the session goes through here, in order
      // and exactly once, which is why the "did a session end" decision lives
      // beside the cache rather than in the gate's render. See the block above
      // `tabUserId` in lib/auth.tsx for the two designs this replaced.
      if (query.queryKey[0] !== ME_QUERY_KEY) return;
      const user = (data as { user?: { id: number } | null } | undefined)?.user;
      if (user) noteSessionConfirmed(user.id);
    },
    onError: (error, query) => {
      // The probe's own failures use the wider test, matching `RequireAuth`:
      // any answered 4xx means the cache must stop claiming a user. Other
      // queries keep the narrow 401, because only a 401 from them means the
      // SESSION lapsed; their 403s and 404s are about the thing being asked
      // for.
      if (query.queryKey[0] === ME_QUERY_KEY) {
        if (!isSettledClientError(error)) return;
        // Tell the session watcher WHICH answer this was. Only a 401 means the
        // session ended; a 403 is a disabled account or a proxy, and must not
        // be described as one.
        //
        // The order relative to the write below does NOT matter, and an earlier
        // version of this comment claimed it did. `setQueryData` does not fire
        // `onSuccess`, and `{ user: null }` would fail its `if (user)` test
        // anyway. A claimed ordering with no test behind it is the shape that
        // gets tidied away by the next reader who measures it correctly.
        noteProbeAnswer(statusOf(error));
        queryClient.setQueryData(getGetCurrentUserQueryKey(), { user: null });
        return;
      }
      if (!isUnauthorized(error)) return;
      queryClient.invalidateQueries({
        queryKey: getGetCurrentUserQueryKey(),
      });
    },
  }),
  mutationCache: new MutationCache({
    onError: (error, _vars, _ctx, mutation) => {
      const key = mutation.options.mutationKey?.[0];
      const isAuthMutation =
        typeof key === "string" && AUTH_MUTATION_KEYS.has(key);
      if (isUnauthorized(error) && !isAuthMutation) {
        queryClient.invalidateQueries({
          queryKey: getGetCurrentUserQueryKey(),
        });
      }
    },
  }),
});

function Router() {
  return (
    <Switch>
      <Route path="/login" component={Login} />
      <Route path="/">
        <RequireAuth>
          <Home />
        </RequireAuth>
      </Route>
      <Route path="/reports/:id">
        <RequireAuth>
          <ReportDetail />
        </RequireAuth>
      </Route>
      {/* The guide, reached from the header on every signed-in screen. Lazy
          for the same reason as its neighbour below, and its fallback carries
          the same argument: on a jobsite link a blank screen and a wrong
          address look identical. */}
      <Route path="/how-to">
        <RequireAuth>
          <Suspense
            fallback={
              <p className="p-6 text-sm text-muted-foreground">
                Loading the guide…
              </p>
            }
          >
            <HowTo />
          </Suspense>
        </RequireAuth>
      </Route>
      {/*
        A diagnostic, not a product screen: unlinked, and it says so on the
        page. It measures whether a phone can usefully compress a walkthrough
        before upload, and it exists in production because there is no staging
        and no machine here can decode this client's HEVC footage.

        Lazy, so its encoder plumbing is not in the bundle every project
        manager downloads on a jobsite. The Suspense fallback is not decoration:
        without one, the first thing the tester sees on a slow link is a blank
        screen, and a blank screen is indistinguishable from a broken address.
      */}
      <Route path="/lab/compression">
        <RequireAuth>
          <Suspense
            fallback={
              <p className="p-6 text-sm text-muted-foreground">
                Loading the compression check…
              </p>
            }
          >
            <CompressionLab />
          </Suspense>
        </RequireAuth>
      </Route>
      <Route component={NotFound} />
    </Switch>
  );
}

function App() {
  return (
    <QueryClientProvider client={queryClient}>
      <TooltipProvider>
        <WouterRouter base={import.meta.env.BASE_URL.replace(/\/$/, "")}>
          <Router />
        </WouterRouter>
        <Toaster />
      </TooltipProvider>
    </QueryClientProvider>
  );
}

export default App;
