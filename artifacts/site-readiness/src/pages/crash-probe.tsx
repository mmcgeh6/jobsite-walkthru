import { useState } from "react";
import { Button } from "@/components/ui/button";

/**
 * A deliberate way to make the app throw, so the recovery screen can be seen
 * working on the machine it has to work on.
 *
 * WHY THIS SHIPS TO PRODUCTION. There is no staging environment here, and a
 * crash screen is invisible until something crashes, so without a trigger the
 * honest status of the recovery screen is "there is a boundary, and nobody has
 * ever seen it catch". That reasoning does not expire.
 *
 * What made it urgent rather than tidy was a reading that does: as of
 * 2026-09-03, error monitoring had recorded no real front end error at all,
 * so waiting for a natural crash meant waiting for something that might be
 * months away, on whichever release nobody happened to be watching.
 *
 * IT IS ITS OWN FILE. The compression diagnostic next to it argues, in its own
 * header, that it touches no product path and that this is what makes shipping
 * an instrument a reversible act rather than a product decision. Hanging a
 * throw off that page would contradict the paragraph that justifies it.
 *
 * VISITING IS SAFE; the throw needs a press. A route that threw on arrival
 * would be a trap for anyone who mistyped, and would fire on every crawl and
 * every preload.
 *
 * THE ERROR NAMES ITSELF. Sentry groups by the error, so a deliberate probe
 * that says what it is stays legible against the real reports rather than
 * becoming noise somebody has to learn to ignore. Nothing else in this product
 * throws this message.
 *
 * Unlinked, like its neighbour: nothing in the app points here, and the only
 * way to arrive is to have been given the address.
 */
export default function CrashProbe() {
  const [armed, setArmed] = useState(false);

  if (armed) {
    throw new Error("Deliberate crash probe from the crash probe screen");
  }

  return (
    <div className="min-h-screen flex items-center justify-center bg-background px-4 py-10">
      <div className="w-full max-w-sm text-center">
        <h1 className="text-xl font-bold uppercase tracking-wider text-balance mb-2">
          Crash probe
        </h1>
        <p className="font-mono text-sm text-muted-foreground text-balance mb-6">
          A diagnostic. Pressing the button below throws on purpose, so the
          recovery screen can be checked. It changes nothing and reports nothing
          about your work.
        </p>
        <Button
          type="button"
          data-crash-probe="trigger"
          onClick={() => setArmed(true)}
          className="w-full min-h-11 rounded-none font-bold uppercase"
        >
          Trigger a crash
        </Button>
      </div>
    </div>
  );
}
