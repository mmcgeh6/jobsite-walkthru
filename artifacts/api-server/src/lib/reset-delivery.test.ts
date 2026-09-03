import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { resolveResetDelivery, resetLinkBase } from "./reset-delivery";
import type { Logger } from "pino";

/**
 * The delivery seam decides whether password reset is switched on at all, and
 * one of its branches is a control: it refuses to write a live reset link into
 * the log of anything that is not explicitly a development machine.
 *
 * That branch had no test, which is the shape of guard that quietly stops
 * working: nothing about a disarmed deployment looks different from a working
 * one until somebody reads a log and finds a usable link in it.
 */
function fakeLog() {
  return {
    warn: vi.fn(),
    error: vi.fn(),
    info: vi.fn(),
  } as unknown as Logger & {
    warn: ReturnType<typeof vi.fn>;
    error: ReturnType<typeof vi.fn>;
  };
}

const prior = {
  delivery: process.env.PASSWORD_RESET_DELIVERY,
  base: process.env.PASSWORD_RESET_LINK_BASE,
  nodeEnv: process.env.NODE_ENV,
};

beforeEach(() => {
  delete process.env.PASSWORD_RESET_DELIVERY;
  delete process.env.PASSWORD_RESET_LINK_BASE;
});

afterEach(() => {
  for (const [key, value] of [
    ["PASSWORD_RESET_DELIVERY", prior.delivery],
    ["PASSWORD_RESET_LINK_BASE", prior.base],
    ["NODE_ENV", prior.nodeEnv],
  ] as const) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

describe("resolveResetDelivery", () => {
  it("is disarmed when nothing is configured", () => {
    expect(resolveResetDelivery(fakeLog())).toBeNull();
  });

  it("is disarmed, loudly, for a mode with nothing behind it", () => {
    process.env.PASSWORD_RESET_DELIVERY = "sendgrid";
    const log = fakeLog();

    expect(resolveResetDelivery(log)).toBeNull();
    expect(log.error).toHaveBeenCalled();
  });

  it("REFUSES the log delivery when NODE_ENV is unset", () => {
    // The case that matters. A check for "production" would pass here and arm
    // a delivery that writes live reset links into the log of a deployment
    // that simply never set the variable. The session cookie in this package
    // uses the same polarity for the same reason.
    process.env.PASSWORD_RESET_DELIVERY = "log";
    delete process.env.NODE_ENV;
    const log = fakeLog();

    expect(resolveResetDelivery(log)).toBeNull();
    expect(log.error).toHaveBeenCalled();
  });

  it("REFUSES the log delivery in production", () => {
    process.env.PASSWORD_RESET_DELIVERY = "log";
    process.env.NODE_ENV = "production";

    expect(resolveResetDelivery(fakeLog())).toBeNull();
  });

  it("allows it only when NODE_ENV says development", () => {
    process.env.PASSWORD_RESET_DELIVERY = "log";
    process.env.NODE_ENV = "development";

    const delivery = resolveResetDelivery(fakeLog());

    expect(delivery).not.toBeNull();
    expect(delivery?.describe).toContain("local only");
  });

  it("describes itself without carrying a credential", async () => {
    process.env.PASSWORD_RESET_DELIVERY = "log";
    process.env.NODE_ENV = "development";
    const log = fakeLog();

    const delivery = resolveResetDelivery(log);
    await delivery?.send("pm@tmeco.com", "https://example.invalid/r?token=abc");

    expect(log.warn).toHaveBeenCalled();
    // The describe string reaches the boot log, so it must never grow into a
    // place a key could be pasted.
    expect(delivery?.describe).not.toMatch(/key|secret|token|password/i);
  });
});

describe("resetLinkBase", () => {
  it("is null when unset, which is half of what disarms the flow", () => {
    expect(resetLinkBase()).toBeNull();
  });

  it("trims one trailing slash so the built link has no double slash", () => {
    process.env.PASSWORD_RESET_LINK_BASE = "https://example.invalid/app/";
    expect(resetLinkBase()).toBe("https://example.invalid/app");
  });

  it("leaves a base that has no trailing slash alone", () => {
    process.env.PASSWORD_RESET_LINK_BASE = "https://example.invalid/app";
    expect(resetLinkBase()).toBe("https://example.invalid/app");
  });
});
