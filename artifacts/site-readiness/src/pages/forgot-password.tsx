import { useRef, useState, type FormEvent } from "react";
import { Link } from "wouter";
import { useRequestPasswordReset } from "@workspace/api-client-react";
import { AuthShell } from "@/components/auth-shell";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { statusOf, isTransportFailure } from "@/lib/api-errors";

// Held here rather than taken from the server's body: this screen must read the
// same whichever deployment it is talking to, and rendering server text into a
// page reachable without a session is a habit worth not starting.
const UNAVAILABLE =
  "Password reset is not switched on yet. Ask your administrator to reset it for you.";
const SIGNAL = "Could not reach the server. Check your signal and try again.";
const SERVER = "Something went wrong at our end. Try again in a moment.";
const TOO_MANY =
  "Too many reset requests for that address. Try again in an hour.";

export function ForgotPassword() {
  const [email, setEmail] = useState("");
  const [fieldError, setFieldError] = useState<string | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [sent, setSent] = useState(false);
  const emailRef = useRef<HTMLInputElement>(null);

  const requestReset = useRequestPasswordReset();

  const handleSubmit = (e: FormEvent) => {
    e.preventDefault();
    if (requestReset.isPending) return;

    if (email.trim() === "") {
      setFieldError("Enter your email.");
      emailRef.current?.focus();
      return;
    }
    setFieldError(null);
    setProblem(null);

    requestReset.mutate(
      { data: { email: email.trim() } },
      {
        // The success copy is deliberately non-committal, because the server is
        // too: it answers the same way for an address with an account and one
        // without, so promising "we sent it" would be a claim this screen
        // cannot make and sometimes a lie.
        onSuccess: () => setSent(true),
        onError: (error) => {
          if (isTransportFailure(error)) {
            setProblem(SIGNAL);
            return;
          }
          const status = statusOf(error);
          if (status === 503) {
            setProblem(UNAVAILABLE);
            return;
          }
          if (status === 429) {
            setProblem(TOO_MANY);
            return;
          }
          if (status === 400) {
            setFieldError("That does not look like an email address.");
            emailRef.current?.focus();
            return;
          }
          setProblem(SERVER);
        },
      },
    );
  };

  if (sent) {
    return (
      <AuthShell title="Check your email" subtitle="Password reset">
        <p className="font-mono text-sm leading-relaxed">
          If that address has an account, a reset link is on its way. The link
          works once and stops working after an hour.
        </p>
        <p className="font-mono text-xs text-muted-foreground mt-4 leading-relaxed">
          Nothing arrived? It may not be the address on your account. Your
          administrator can reset it for you.
        </p>
        <Link
          href="/login"
          className="mt-6 inline-flex min-h-11 items-center touch-manipulation focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring font-mono text-sm underline underline-offset-4"
        >
          Back to sign in
        </Link>
      </AuthShell>
    );
  }

  return (
    <AuthShell title="Reset password" subtitle="Site readiness report tool">
      <form onSubmit={handleSubmit} noValidate className="space-y-5">
        {/* Hidden once the deployment has said reset is not switched on. The
            two sentences are true at different times and were on screen
            together: a promise to send a link, directly above a message
            saying nothing can send one. Live QA is what found it, because
            the tests checked that the refusal appears and that the success
            copy does not, never that the standing promise survives it. */}
        {problem !== UNAVAILABLE && (
          <p className="font-mono text-sm leading-relaxed">
            Enter the email you sign in with and we will send you a link to set
            a new password.
          </p>
        )}

        {problem && (
          <p
            role="alert"
            data-reset-problem
            className="border-l-4 border-destructive bg-destructive/10 py-2 pl-4 font-mono text-sm"
          >
            {problem}
          </p>
        )}

        <div className="space-y-2">
          <Label
            htmlFor="reset-email"
            className="font-bold uppercase text-xs tracking-wider"
          >
            Email
          </Label>
          <Input
            id="reset-email"
            ref={emailRef}
            type="email"
            inputMode="email"
            autoComplete="username"
            autoCapitalize="none"
            spellCheck={false}
            value={email}
            aria-invalid={fieldError ? true : undefined}
            aria-describedby={fieldError ? "reset-email-error" : undefined}
            onChange={(e) => {
              setEmail(e.target.value);
              if (fieldError) setFieldError(null);
            }}
          />
          {fieldError && (
            <p
              id="reset-email-error"
              className="font-mono text-xs text-destructive"
            >
              {fieldError}
            </p>
          )}
        </div>

        <Button
          type="submit"
          className="w-full"
          aria-busy={requestReset.isPending}
          disabled={requestReset.isPending}
        >
          {requestReset.isPending ? "Sending…" : "Send Reset Link"}
        </Button>

        <Link
          href="/login"
          className="block min-h-11 content-center text-center touch-manipulation focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring font-mono text-sm underline underline-offset-4"
        >
          Back to sign in
        </Link>
      </form>
    </AuthShell>
  );
}
