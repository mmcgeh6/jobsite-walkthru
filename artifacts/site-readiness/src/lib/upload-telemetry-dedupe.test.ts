import { afterEach, describe, expect, it } from "vitest";
import * as Sentry from "@sentry/react";
import {
  reportUploadOutcome,
  scrubBreadcrumb,
  scrubEvent,
} from "./observability";

/**
 * The one test in this repository that runs a REAL Sentry client.
 *
 * WHY IT HAS TO. Every other Sentry test mocks `@sentry/react` outright, which
 * is right for the scrub contract and useless for this one: the defect it
 * guards lives inside the SDK's own integration chain, downstream of the call
 * this module makes. A spy on `captureMessage` sees every emission and passes
 * against a design that ships one event in three.
 *
 * WHAT THE DEFECT WAS. Sentry's browser defaults include the Dedupe
 * integration, and `initSentry` passes no `integrations`, so it is on in
 * production. Dedupe drops an event whose `message`, `fingerprint` and stack
 * frames match the previously KEPT event; it reads neither tags nor extra. An
 * upload counter with a constant message and the varying data beside it is
 * exactly that shape, and `previousEvent` only advances on a keep, so a RUN of
 * identical outcomes collapses to one. Three retries of one failing upload
 * would have been counted as one failure, in the direction that makes the
 * product look healthier than it is.
 *
 * The events therefore go out parameterized, which populates `logentry` and
 * leaves `event.message` undefined, and `_isSameMessageEvent` bails the moment
 * both events lack a message.
 *
 * TWO HALVES, AND NEITHER IS ENOUGH ALONE. This file proves a parameterized
 * message survives the real Dedupe integration. `observability.test.ts` proves
 * `initSentry` ships no `integrations` override, which is what makes Dedupe
 * present in production in the first place. Split because the second is only
 * observable through the mocked `init`, and the first is only observable
 * through a real client.
 */

type Recorded = { events: unknown[] };

/**
 * A real client with a real integration chain and a transport that records
 * instead of sending.
 *
 * `integrations` is deliberately NOT passed, exactly as `initSentry` does not
 * pass it, because the default set is the thing under test. Passing it here
 * would be a test that proves a configuration nothing ships.
 */
function initRecordingClient(): Recorded {
  const recorded: Recorded = { events: [] };
  Sentry.init({
    dsn: "https://examplePublicKey@o0.ingest.sentry.io/0",
    // BOTH scrubs the product ships, so an event this chain would drop or
    // mangle fails here rather than in production. `beforeBreadcrumb` matters
    // as much as `beforeSend`: the breadcrumb ring is the channel a filename
    // was actually found leaking through, and wiring only the event scrub left
    // this file's own teardown defending a path it never exercised.
    beforeSend: scrubEvent,
    beforeBreadcrumb: scrubBreadcrumb,
    transport: () => ({
      send: async (envelope: unknown) => {
        recorded.events.push(envelope);
        return {};
      },
      flush: async () => true,
    }),
  });
  return recorded;
}

/** The envelope is [header, [[itemHeader, payload], ...]]. */
function payloads(recorded: Recorded): Record<string, unknown>[] {
  return recorded.events.map((envelope) => {
    const items = (envelope as [unknown, [unknown, unknown][]])[1];
    const first = items[0];
    if (!first) throw new Error("envelope carried no item");
    return first[1] as Record<string, unknown>;
  });
}

const OUTCOME = {
  outcome: "failed" as const,
  failure: "incomplete" as const,
  bytesSent: 6200,
  bytesTotal: 10000,
  percent: 62,
  elapsedMs: 4100,
  bodySentMs: null,
  bodyFullySent: false,
};

afterEach(async () => {
  // `close` disables the client and does NOT clear the scopes, so breadcrumbs
  // and tags from one test would ride along on the next test's event in this
  // same worker. That matters more here than anywhere else in the suite:
  // breadcrumbs are exactly the channel a filename was found leaking through.
  await Sentry.close(0);
  Sentry.getCurrentScope().clear();
  Sentry.getIsolationScope().clear();
  Sentry.getGlobalScope().clear();
});

describe("upload telemetry against a real Sentry client", () => {
  it("ships BOTH of two identical consecutive outcomes", async () => {
    // The whole card is a counter. Before the message was parameterized this
    // shipped one event and the second was dropped by Dedupe, so a run of
    // retries of the same failing upload counted once.
    const recorded = initRecordingClient();

    reportUploadOutcome(OUTCOME);
    reportUploadOutcome(OUTCOME);
    await Sentry.flush(0);

    expect(payloads(recorded)).toHaveLength(2);
  });

  it("is a positive control: an unparameterized twin IS dropped", async () => {
    // Without this the test above proves only that two calls produced two
    // events, which would also pass if Dedupe were absent from the chain for
    // some unrelated reason. This asserts the integration is present and
    // actively dropping, so the survival above is the parameterization doing
    // the work rather than an inert instrument.
    const recorded = initRecordingClient();

    Sentry.captureMessage("walkthrough upload failed", { level: "info" });
    Sentry.captureMessage("walkthrough upload failed", { level: "info" });
    await Sentry.flush(0);

    expect(payloads(recorded)).toHaveLength(1);
  });

  it("leaves event.message unset and puts the text in logentry", async () => {
    // The mechanism the survival rests on, asserted directly. If a future SDK
    // populated `message` for a parameterized string as well, the test above
    // would go red and this one says why.
    const recorded = initRecordingClient();

    reportUploadOutcome(OUTCOME);
    await Sentry.flush(0);

    const [event] = payloads(recorded);
    expect(event?.["message"]).toBeUndefined();
    expect(event?.["logentry"]).toMatchObject({
      message: "walkthrough upload %s",
      params: ["failed"],
    });
  });

  it("carries every number through the scrub unchanged", async () => {
    // `scrubStringsDeep` walks `extra` rewriting strings. Numbers and null are
    // supposed to pass through, and this is the assertion that they do, made
    // on the real event rather than on the scrub function in isolation.
    const recorded = initRecordingClient();

    reportUploadOutcome(OUTCOME);
    await Sentry.flush(0);

    const [event] = payloads(recorded);
    expect(event?.["extra"]).toEqual({
      bytes_sent: 6200,
      bytes_total: 10000,
      percent: 62,
      elapsed_ms: 4100,
      body_sent_ms: null,
      body_fully_sent: false,
    });
  });

  it("carries exactly the tags it is meant to, and no others", async () => {
    // An EXACT key set rather than a check for absence. Absence assertions on
    // this event pass against an event that was never sent, and they never
    // fail for a field somebody adds later, which is the case that matters:
    // two `UploadFailure` kinds carry a server sentence, and one of those
    // sentences names the jobsite.
    const recorded = initRecordingClient();

    reportUploadOutcome({ ...OUTCOME, status: 409 });
    await Sentry.flush(0);

    const [event] = payloads(recorded);
    expect(Object.keys(event?.["tags"] as object).sort()).toEqual([
      "upload.failure",
      "upload.outcome",
      "upload.status",
    ]);
  });
});

describe("the breadcrumb ring every event carries", () => {
  it("does not carry a filename out of a click on the file card", async () => {
    // The end-to-end version of the leak fixed in 93ceeca, against a real
    // client with the real DOM breadcrumb integration and the real scrub. The
    // unit test asserts what the scrub function returns; this asserts what
    // actually leaves the SDK, which is the thing that was wrong.
    const recorded = initRecordingClient();

    const card = document.createElement("p");
    card.title = "sentinel-walkthrough-zqx.mp4";
    document.body.appendChild(card);
    card.dispatchEvent(new Event("click", { bubbles: true }));

    reportUploadOutcome(OUTCOME);
    await Sentry.flush(0);

    const [event] = payloads(recorded);
    const serialized = JSON.stringify(event);
    // Positive control first: the breadcrumb has to BE there, or the absence
    // below is measuring an empty ring.
    expect(serialized).toContain("ui.click");
    expect(serialized).not.toContain("sentinel-walkthrough-zqx.mp4");
    card.remove();
  });
});
