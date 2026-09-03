import type { Logger } from "pino";

/**
 * How a password reset link reaches the person who asked for it.
 *
 * WHY THIS IS A SEAM RATHER THAN A PROVIDER. This product has never sent an
 * email: there is no provider, no account, no sending domain and no credential.
 * Choosing one is a decision with a client-visible consequence, since the
 * message arrives at a project manager's inbox from some sender, so the choice
 * does not belong to whoever merges this. The flow therefore ships COMPLETE and
 * DISARMED, the way the walkthrough archive and the orphan sweep already do
 * here: merging deploys the code and switches nothing on.
 *
 * WHAT DISARMED MEANS, precisely. `resolveResetDelivery` returns null, the
 * route answers that reset is unavailable, and it answers that for EVERY
 * address. That last part is the load-bearing half: a disarmed deployment must
 * not become an account oracle by refusing known addresses differently from
 * unknown ones.
 *
 * ADDING A REAL PROVIDER is a new branch here plus its own variables in
 * `.env.example`. Nothing else in the product needs to change.
 */
export interface ResetDelivery {
  /** Human-readable, for the boot log. Never a credential. */
  readonly describe: string;
  /**
   * The signal is in the signature while there is still only one
   * implementation, because this repository already learned that lesson on its
   * storage client: a provider added at a seam with no deadline hangs the
   * request that awaits it, and retrofitting the parameter afterwards means
   * touching every caller at the moment it is least convenient.
   */
  send(to: string, link: string, signal?: AbortSignal): Promise<void>;
}

/**
 * Writes the link to the log instead of sending it. For local work only: it
 * puts a live reset link in the log, so it is refused when NODE_ENV says
 * production rather than trusted to be configured correctly.
 */
function logDelivery(log: Logger): ResetDelivery {
  return {
    describe: "log (local only, the link is written to the log)",
    async send(to, link) {
      log.warn({ to, link }, "Password reset link NOT sent, written here");
    },
  };
}

export function resolveResetDelivery(log: Logger): ResetDelivery | null {
  const mode = process.env.PASSWORD_RESET_DELIVERY;
  if (!mode) return null;

  if (mode === "log") {
    // The same polarity the session cookie uses, and for the same reason:
    // NODE_ENV is not guaranteed to be set on the host, so a check for
    // "production" fails OPEN and would write a live reset link into the log
    // of a deployment that simply never set the variable.
    if (process.env.NODE_ENV !== "development") {
      log.error(
        "PASSWORD_RESET_DELIVERY=log is refused unless NODE_ENV is explicitly " +
          "development: it writes a live reset link into the log. Password " +
          "reset stays disarmed.",
      );
      return null;
    }
    return logDelivery(log);
  }

  log.error(
    { mode },
    "PASSWORD_RESET_DELIVERY is set to a value with no delivery behind it. " +
      "Password reset stays disarmed.",
  );
  return null;
}

/**
 * The address a reset link points at. Separate from the delivery choice because
 * the link is built even when nothing sends it, and a wrong base silently
 * produces links that go nowhere.
 */
export function resetLinkBase(): string | null {
  const base = process.env.PASSWORD_RESET_LINK_BASE;
  if (!base) return null;
  return base.endsWith("/") ? base.slice(0, -1) : base;
}
