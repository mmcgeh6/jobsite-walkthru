import { useRef, useState, type FormEvent } from "react";
import { Redirect, useLocation } from "wouter";
import { useQueryClient } from "@tanstack/react-query";
import { Loader2, AlertTriangle, LogIn } from "lucide-react";
import { BrandPlate } from "@/components/brand-mark";
import {
  useLogin,
  useGetCurrentUser,
  getGetCurrentUserQueryKey,
} from "@workspace/api-client-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { AUTH_QUERY_OPTIONS } from "@/lib/auth";

export function Login() {
  const [, navigate] = useLocation();
  const queryClient = useQueryClient();
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [errors, setErrors] = useState<{ email?: string; password?: string }>(
    {},
  );

  const emailRef = useRef<HTMLInputElement>(null);
  const passwordRef = useRef<HTMLInputElement>(null);

  const login = useLogin();

  // Already authenticated (e.g. navigated to /login by hand): go straight home.
  // Shares AUTH_QUERY_OPTIONS with the guard so retry/staleTime stay in sync.
  const { data: me } = useGetCurrentUser(AUTH_QUERY_OPTIONS);
  if (me?.user) return <Redirect to="/" />;

  const serverError = login.isError
    ? ((login.error as { data?: { error?: string } }).data?.error ??
      "Something went wrong. Please try again.")
    : null;

  // The submit button stays enabled until the request is in flight; empty fields
  // are caught on submit with an inline message and focus moved to the first
  // offending field, rather than by disabling the button with no explanation.
  const handleSubmit = (e: FormEvent) => {
    e.preventDefault();
    if (login.isPending) return;

    const nextErrors: { email?: string; password?: string } = {};
    if (email.trim() === "") nextErrors.email = "Enter your email.";
    if (password === "") nextErrors.password = "Enter your password.";
    setErrors(nextErrors);

    if (nextErrors.email) {
      emailRef.current?.focus();
      return;
    }
    if (nextErrors.password) {
      passwordRef.current?.focus();
      return;
    }

    login.mutate(
      { data: { email: email.trim(), password } },
      {
        onSuccess: async () => {
          await queryClient.invalidateQueries({
            queryKey: getGetCurrentUserQueryKey(),
          });
          navigate("/");
        },
      },
    );
  };

  return (
    <div className="min-h-screen flex flex-col items-center justify-center bg-background px-4 py-10 selection:bg-primary selection:text-primary-foreground">
      <div className="w-full max-w-sm">
        {/* Brand */}
        <div className="flex items-center gap-3 mb-8">
          {/* Bigger than the header's, on purpose. This is the one screen where
              identity does work: it answers "is this the right app, is this
              legitimate" before anyone types a password. */}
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
              Sign In
            </h1>
            <p className="text-muted-foreground font-mono mt-1 uppercase text-xs">
              Site readiness report tool
            </p>
          </div>

          <form onSubmit={handleSubmit} noValidate className="space-y-5">
            <div className="space-y-2">
              <Label
                htmlFor="email"
                className="font-bold uppercase text-xs tracking-wider"
              >
                Email
              </Label>
              <Input
                id="email"
                name="email"
                type="email"
                inputMode="email"
                autoComplete="username"
                autoCapitalize="none"
                autoCorrect="off"
                spellCheck={false}
                ref={emailRef}
                placeholder="you@tmeco.com"
                value={email}
                onChange={(e) => {
                  setEmail(e.target.value);
                  if (errors.email)
                    setErrors((p) => ({ ...p, email: undefined }));
                }}
                disabled={login.isPending}
                aria-invalid={errors.email ? true : undefined}
                aria-describedby={errors.email ? "email-error" : undefined}
                className="font-mono bg-background border-2 focus-visible:ring-0 focus-visible:border-primary rounded-none h-12 touch-manipulation"
              />
              {errors.email && (
                <p
                  id="email-error"
                  role="alert"
                  className="text-destructive text-xs font-mono"
                >
                  {errors.email}
                </p>
              )}
            </div>

            <div className="space-y-2">
              <Label
                htmlFor="password"
                className="font-bold uppercase text-xs tracking-wider"
              >
                Password
              </Label>
              <Input
                id="password"
                name="password"
                type="password"
                autoComplete="current-password"
                ref={passwordRef}
                placeholder="Your password"
                value={password}
                onChange={(e) => {
                  setPassword(e.target.value);
                  if (errors.password)
                    setErrors((p) => ({ ...p, password: undefined }));
                }}
                disabled={login.isPending}
                aria-invalid={errors.password ? true : undefined}
                aria-describedby={
                  errors.password ? "password-error" : undefined
                }
                className="font-mono bg-background border-2 focus-visible:ring-0 focus-visible:border-primary rounded-none h-12 touch-manipulation"
              />
              {errors.password && (
                <p
                  id="password-error"
                  role="alert"
                  className="text-destructive text-xs font-mono"
                >
                  {errors.password}
                </p>
              )}
            </div>

            {serverError && (
              <div
                role="alert"
                aria-live="polite"
                className="flex items-start gap-2 border-2 border-destructive/40 bg-destructive/5 text-destructive p-3 text-sm font-mono"
              >
                <AlertTriangle
                  className="w-4 h-4 mt-0.5 shrink-0"
                  aria-hidden="true"
                />
                <span>{serverError}</span>
              </div>
            )}

            <Button
              type="submit"
              disabled={login.isPending}
              className="w-full h-12 text-base font-bold tracking-widest uppercase rounded-none touch-manipulation"
            >
              {login.isPending ? (
                <>
                  <Loader2
                    className="mr-2 h-5 w-5 animate-spin"
                    aria-hidden="true"
                  />
                  Signing in…
                </>
              ) : (
                <>
                  <LogIn className="mr-2 h-5 w-5" aria-hidden="true" />
                  Sign In
                </>
              )}
            </Button>
          </form>
        </div>

        <p className="text-center text-xs font-mono text-muted-foreground mt-6">
          Accounts are provisioned by your administrator.
        </p>
      </div>
    </div>
  );
}
