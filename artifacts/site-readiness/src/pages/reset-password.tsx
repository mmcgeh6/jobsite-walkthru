import { useEffect, useRef, useState, type FormEvent } from "react";
import { Link, useSearchParams } from "wouter";
import { useResetPassword } from "@workspace/api-client-react";
import { AuthShell } from "@/components/auth-shell";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { statusOf, isTransportFailure } from "@/lib/api-errors";

// Kept in step with the server, which refuses anything shorter. Two numbers
// that must agree, and reset-password.test.tsx asserts the copy carries this
// one so a change on either side does not leave the screen promising a rule
// the API does not apply.
export const MIN_PASSWORD_LENGTH = 12;

const SIGNAL = "Could not reach the server. Check your signal and try again.";
const SERVER = "Something went wrong at our end. Try again in a moment.";
const SPENT =
  "That link has expired or has already been used. Ask for a new one.";

export function ResetPassword() {
  const [params] = useSearchParams();
  // Captured ONCE. The effect below scrubs the address, so reading it again on
  // a later render would find nothing and flip this screen to "link
  // incomplete" in the middle of somebody using it.
  const [token] = useState(() => params.get("token") ?? "");

  useEffect(() => {
    if (token === "") return;
    // A reset link in the address bar outlives the reset. It stays in the
    // browser's history, and it rides along as a Referer on anything the page
    // loads afterwards. Nothing here needs it once it is in hand.
    window.history.replaceState({}, "", window.location.pathname);
  }, [token]);

  const [password, setPassword] = useState("");
  const [fieldError, setFieldError] = useState<string | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [done, setDone] = useState(false);
  const passwordRef = useRef<HTMLInputElement>(null);

  const reset = useResetPassword();

  // A link that arrives without its token is not a failed attempt, it is a
  // broken link. Saying so up front beats letting somebody type a new password
  // and then refusing it for a reason that is not about what they typed.
  if (token === "") {
    return (
      <AuthShell title="Link incomplete" subtitle="Password reset">
        <p className="font-mono text-sm leading-relaxed">
          This reset link is missing part of its address. Some mail apps break
          long links across lines. Ask for a new one and open it in one piece.
        </p>
        <Link
          href="/forgot-password"
          className="mt-6 inline-flex min-h-11 items-center touch-manipulation focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring font-mono text-sm underline underline-offset-4"
        >
          Ask for a new link
        </Link>
      </AuthShell>
    );
  }

  if (done) {
    return (
      <AuthShell title="Password changed" subtitle="Password reset">
        <p className="font-mono text-sm leading-relaxed">
          Your password is set and you have been signed out everywhere else.
          Sign in with the new one.
        </p>
        <Link
          href="/login"
          className="mt-6 inline-flex min-h-11 items-center touch-manipulation focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring font-mono text-sm underline underline-offset-4"
        >
          Go to sign in
        </Link>
      </AuthShell>
    );
  }

  const handleSubmit = (e: FormEvent) => {
    e.preventDefault();
    if (reset.isPending) return;

    if (password.length < MIN_PASSWORD_LENGTH) {
      setFieldError(
        `Use at least ${MIN_PASSWORD_LENGTH} characters. Longer is better than complicated.`,
      );
      passwordRef.current?.focus();
      return;
    }
    setFieldError(null);
    setProblem(null);

    reset.mutate(
      { data: { token, password } },
      {
        onSuccess: () => setDone(true),
        onError: (error) => {
          if (isTransportFailure(error)) {
            setProblem(SIGNAL);
            return;
          }
          // Expired, unknown and already used all arrive as one status, on
          // purpose. The screen offers the only thing that helps for all three.
          if (statusOf(error) === 400) {
            setProblem(SPENT);
            return;
          }
          setProblem(SERVER);
        },
      },
    );
  };

  return (
    <AuthShell title="Set a new password" subtitle="Password reset">
      <form onSubmit={handleSubmit} noValidate className="space-y-5">
        {problem && (
          <p
            role="alert"
            data-reset-problem
            className="border-l-4 border-destructive bg-destructive/10 py-2 pl-4 font-mono text-sm"
          >
            {problem}
            {problem === SPENT && (
              <Link
                href="/forgot-password"
                className="mt-2 block min-h-11 content-center touch-manipulation focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring underline underline-offset-4"
              >
                Ask for a new link
              </Link>
            )}
          </p>
        )}

        <div className="space-y-2">
          <Label
            htmlFor="new-password"
            className="font-bold uppercase text-xs tracking-wider"
          >
            New password
          </Label>
          <Input
            id="new-password"
            ref={passwordRef}
            type="password"
            autoComplete="new-password"
            value={password}
            aria-invalid={fieldError ? true : undefined}
            aria-describedby="new-password-hint"
            onChange={(e) => {
              setPassword(e.target.value);
              if (fieldError) setFieldError(null);
            }}
          />
          <p
            id="new-password-hint"
            className={
              fieldError
                ? "font-mono text-xs text-destructive"
                : "font-mono text-xs text-muted-foreground"
            }
          >
            {fieldError ??
              `At least ${MIN_PASSWORD_LENGTH} characters. Longer is better than complicated.`}
          </p>
        </div>

        <Button
          type="submit"
          className="w-full"
          aria-busy={reset.isPending}
          disabled={reset.isPending}
        >
          {reset.isPending ? "Saving…" : "Set Password"}
        </Button>
      </form>
    </AuthShell>
  );
}
