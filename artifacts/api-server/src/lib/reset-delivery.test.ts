import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import {
  resolveResetDelivery,
  resetLinkBase,
  RESET_TOKEN_TTL_MS,
} from "./reset-delivery";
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
  apiKey: process.env.RESEND_API_KEY,
  from: process.env.PASSWORD_RESET_FROM,
};

beforeEach(() => {
  delete process.env.PASSWORD_RESET_DELIVERY;
  delete process.env.PASSWORD_RESET_LINK_BASE;
  delete process.env.RESEND_API_KEY;
  delete process.env.PASSWORD_RESET_FROM;
});

afterEach(() => {
  for (const [key, value] of [
    ["PASSWORD_RESET_DELIVERY", prior.delivery],
    ["PASSWORD_RESET_LINK_BASE", prior.base],
    ["NODE_ENV", prior.nodeEnv],
    ["RESEND_API_KEY", prior.apiKey],
    ["PASSWORD_RESET_FROM", prior.from],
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

/**
 * The resend branch, which is the first delivery in this product that leaves
 * the process.
 *
 * Two things shape every test below. The refusal has to be identical for a
 * known and an unknown address, so nothing here may make a send failure
 * observable to the requester. And the thrown error is what the route writes to
 * the log: pino's `err` serializer walks message, stack and `cause`, so what is
 * ATTACHED to that error is as published as what is in its message.
 */
const KEY = "re_test_0123456789";
const FROM = "Texas Metal <noreply@replies.tmeco.com>";
const LINK = "https://app.tmeco.invalid/reset-password?token=sekrit-token";

/** A resolver from a module with its own log latch, so one test cannot mute the next. */
async function freshResolve() {
  vi.resetModules();
  return (await import("./reset-delivery")).resolveResetDelivery;
}

function recordingFetch(answer: Response | (() => Promise<Response>)) {
  const calls: { url: string; init: RequestInit }[] = [];
  const impl = (async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), init: init ?? {} });
    return typeof answer === "function" ? answer() : answer;
  }) as unknown as typeof fetch;
  return { impl, calls };
}

async function armedResend(
  fetchImpl: typeof fetch,
): Promise<NonNullable<Awaited<ReturnType<typeof resolveResetDelivery>>>> {
  process.env.PASSWORD_RESET_DELIVERY = "resend";
  process.env.RESEND_API_KEY = KEY;
  process.env.PASSWORD_RESET_FROM = FROM;
  const resolve = await freshResolve();
  const delivery = resolve(fakeLog(), fetchImpl);
  expect(delivery).not.toBeNull();
  return delivery!;
}

describe("resolveResetDelivery, resend mode", () => {
  it("stays disarmed when the key is missing", async () => {
    process.env.PASSWORD_RESET_DELIVERY = "resend";
    process.env.PASSWORD_RESET_FROM = FROM;
    const log = fakeLog();

    expect((await freshResolve())(log)).toBeNull();
    expect(log.error).toHaveBeenCalled();
  });

  it("stays disarmed when the sender address is missing", async () => {
    process.env.PASSWORD_RESET_DELIVERY = "resend";
    process.env.RESEND_API_KEY = KEY;
    const log = fakeLog();

    expect((await freshResolve())(log)).toBeNull();
    expect(log.error).toHaveBeenCalled();
  });

  it.each([
    "noreply",
    "@replies.tmeco.com",
    "noreply@",
    "noreply@tmeco",
    "no reply@tmeco.com",
    "a@b.com, c@d.com",
    "Texas Metal <noreply@tmeco>",
    "Texas Metal <noreply@tmeco.com",
  ])(
    "stays disarmed for a sender that cannot be delivered from: %s",
    async (bad) => {
      process.env.PASSWORD_RESET_DELIVERY = "resend";
      process.env.RESEND_API_KEY = KEY;
      process.env.PASSWORD_RESET_FROM = bad;
      const log = fakeLog();

      expect((await freshResolve())(log)).toBeNull();
      expect(log.error).toHaveBeenCalled();
    },
  );

  it.each([
    "noreply@replies.tmeco.com",
    "Texas Metal <noreply@replies.tmeco.com>",
    "Texas Metal Equipment <no-reply@mail.example.co.uk>",
  ])("arms on a sender shaped like an address: %s", async (good) => {
    process.env.PASSWORD_RESET_DELIVERY = "resend";
    process.env.RESEND_API_KEY = KEY;
    process.env.PASSWORD_RESET_FROM = good;

    expect((await freshResolve())(fakeLog())).not.toBeNull();
  });

  it("says the misconfiguration ONCE, not once per request", async () => {
    // The resolver runs per request, before the throttle, so an unlatched
    // refusal writes one error line for every forgot-password attempt.
    process.env.PASSWORD_RESET_DELIVERY = "resend";
    process.env.PASSWORD_RESET_FROM = FROM;
    const resolve = await freshResolve();
    const log = fakeLog();

    expect(resolve(log)).toBeNull();
    expect(resolve(log)).toBeNull();
    expect(resolve(log)).toBeNull();

    expect(log.error).toHaveBeenCalledTimes(1);
  });

  it("describes itself for the boot log without carrying the key", async () => {
    const delivery = await armedResend(recordingFetch(new Response("{}")).impl);

    expect(delivery.describe).toContain("resend");
    expect(delivery.describe).not.toContain(KEY);
  });
});

describe("the resend delivery's send", () => {
  it("posts the message to Resend's send endpoint", async () => {
    const { impl, calls } = recordingFetch(
      new Response(JSON.stringify({ id: "abc" }), { status: 200 }),
    );
    const delivery = await armedResend(impl);
    const signal = AbortSignal.timeout(5_000);

    await delivery.send("pm@tmeco.com", LINK, signal);

    expect(calls).toHaveLength(1);
    const [call] = calls;
    expect(call.url).toBe("https://api.resend.com/emails");
    expect(call.init.method).toBe("POST");
    const headers = new Headers(call.init.headers);
    expect(headers.get("authorization")).toBe(`Bearer ${KEY}`);
    expect(headers.get("content-type")).toBe("application/json");
    expect(call.init.signal).toBe(signal);

    const body = JSON.parse(String(call.init.body));
    expect(body.from).toBe(FROM);
    expect(body.to).toBe("pm@tmeco.com");
    expect(typeof body.subject).toBe("string");
    expect(body.subject.length).toBeGreaterThan(0);
    expect(body.text).toContain(LINK);
    // The link expires, and a message that does not say so sends the reader
    // back to a dead page hours later with nothing to explain it.
    expect(body.text).toContain(`${RESET_TOKEN_TTL_MS / 60_000} minutes`);
  });

  it("fails with the status and the provider's error name", async () => {
    const { impl } = recordingFetch(
      new Response(
        JSON.stringify({
          statusCode: 403,
          name: "validation_error",
          message: `The ${FROM} domain is not verified`,
        }),
        { status: 403 },
      ),
    );
    const delivery = await armedResend(impl);

    await expect(delivery.send("pm@tmeco.com", LINK)).rejects.toThrow(
      /403.*validation_error/,
    );
  });

  it("still names the status when the body is not JSON", async () => {
    // A proxy answering 502 with an HTML page makes a res.json() throw before
    // anything has recorded the status, which is the one fact worth having.
    const { impl } = recordingFetch(
      new Response("<html><body>Bad Gateway</body></html>", {
        status: 502,
        headers: { "content-type": "text/html" },
      }),
    );
    const delivery = await armedResend(impl);

    await expect(delivery.send("pm@tmeco.com", LINK)).rejects.toThrow(/502/);
  });

  it("throws a failure that is safe to log WHOLE, with no cause chain", async () => {
    const { impl } = recordingFetch(
      new Response(JSON.stringify({ name: "rate_limit_exceeded" }), {
        status: 429,
      }),
    );
    const delivery = await armedResend(impl);

    const err = await delivery.send("pm@tmeco.com", LINK).then(
      () => null,
      (e: unknown) => e,
    );

    expect(err).toBeInstanceOf(Error);
    const thrown = err as Error;
    // pino's err serializer walks message, stack and cause, so all three are
    // published to a log that outlives the request.
    expect(thrown.cause).toBeUndefined();
    const published = `${thrown.name} ${thrown.message} ${thrown.stack}`;
    expect(published).not.toContain(KEY);
    expect(published).not.toContain(LINK);
    expect(published).not.toContain("sekrit-token");
    expect(published).toContain("429");
  });

  it("names a deadline differently from a host it could not reach", async () => {
    const aborted = recordingFetch(() =>
      Promise.reject(
        new DOMException("The operation timed out", "TimeoutError"),
      ),
    );
    const unreachable = recordingFetch(() =>
      Promise.reject(
        Object.assign(new TypeError("fetch failed"), {
          cause: Object.assign(
            new Error("getaddrinfo ENOTFOUND api.resend.com"),
            {
              code: "ENOTFOUND",
            },
          ),
        }),
      ),
    );
    const tls = recordingFetch(() =>
      Promise.reject(
        Object.assign(new TypeError("fetch failed"), {
          cause: Object.assign(new Error("certificate has expired"), {
            code: "CERT_HAS_EXPIRED",
          }),
        }),
      ),
    );

    const deadlineErr = await (await armedResend(aborted.impl))
      .send("pm@tmeco.com", LINK)
      .then(
        () => null,
        (e: Error) => e,
      );
    const dnsErr = await (await armedResend(unreachable.impl))
      .send("pm@tmeco.com", LINK)
      .then(
        () => null,
        (e: Error) => e,
      );
    const tlsErr = await (await armedResend(tls.impl))
      .send("pm@tmeco.com", LINK)
      .then(
        () => null,
        (e: Error) => e,
      );

    for (const e of [deadlineErr, dnsErr, tlsErr]) {
      expect(e).toBeInstanceOf(Error);
      expect(e?.cause).toBeUndefined();
    }
    expect(deadlineErr?.message).toMatch(/deadline/i);
    expect(dnsErr?.message).toContain("ENOTFOUND");
    expect(dnsErr?.message).not.toMatch(/deadline/i);
    expect(tlsErr?.message).toContain("CERT_HAS_EXPIRED");
    expect(tlsErr?.message).not.toBe(dnsErr?.message);
  });
});

describe("the sender shapes that decide whether resend arms", () => {
  it.each([
    "noreply@.com",
    "noreply@tmeco.com.",
    "noreply@tmeco..com",
    "Texas Metal <noreply@tmeco..com>",
  ])("stays disarmed for a malformed domain: %s", async (bad) => {
    // One fixture per rule. A domain that is empty, that ends in a dot or that
    // carries an empty label is refused by the provider at send time, which is
    // after the person has already been told a link is on its way.
    process.env.PASSWORD_RESET_DELIVERY = "resend";
    process.env.RESEND_API_KEY = KEY;
    process.env.PASSWORD_RESET_FROM = bad;
    const log = fakeLog();

    expect((await freshResolve())(log)).toBeNull();
    expect(log.error).toHaveBeenCalled();
  });
});

describe("what the resend delivery does with a body it did not write", () => {
  it("stops reading a refusal body at the limit and cancels the rest", async () => {
    let chunks = 0;
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        chunks += 1;
        controller.enqueue(new TextEncoder().encode("x".repeat(1_000)));
      },
      cancel() {
        cancelled = true;
      },
    });
    const { impl } = recordingFetch(new Response(body, { status: 500 }));
    const delivery = await armedResend(impl);

    await expect(delivery.send("pm@tmeco.com", LINK)).rejects.toThrow(/500/);

    expect(cancelled).toBe(true);
    // Without the bound this pulls until the stream ends, which it never does.
    expect(chunks).toBeLessThanOrEqual(3);
  });

  it("names the status when the refusal carries no body at all", async () => {
    const { impl } = recordingFetch(new Response(null, { status: 503 }));
    const delivery = await armedResend(impl);

    await expect(delivery.send("pm@tmeco.com", LINK)).rejects.toThrow(/503/);
  });

  it("releases the body of a send that SUCCEEDED", async () => {
    // An unconsumed body holds its connection until the response is collected.
    // A stream that never closes can only end by being cancelled, and only
    // something that actually consumed it cancels: a ReadableStream pulls its
    // first chunk on its own, so counting reads would pass either way.
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.enqueue(new TextEncoder().encode("x".repeat(1_000)));
      },
      cancel() {
        cancelled = true;
      },
    });
    const { impl } = recordingFetch(new Response(body, { status: 200 }));
    const delivery = await armedResend(impl);

    await delivery.send("pm@tmeco.com", LINK);

    expect(cancelled).toBe(true);
  });
});

describe("how a transport failure is named", () => {
  it("reports an ABORTED send as a deadline, the same as a timeout", async () => {
    const { impl } = recordingFetch(() =>
      Promise.reject(
        new DOMException("This operation was aborted", "AbortError"),
      ),
    );
    const delivery = await armedResend(impl);

    const err = await delivery.send("pm@tmeco.com", LINK).then(
      () => null,
      (e: Error) => e,
    );

    expect(err?.message).toMatch(/deadline/i);
  });

  it("falls back to the cause's NAME when it carries no code", async () => {
    // The ordinary undici shape for several socket errors. Reporting it as
    // "unknown" puts three different faults under one sentence.
    const { impl } = recordingFetch(() =>
      Promise.reject(
        Object.assign(new TypeError("fetch failed"), {
          cause: Object.assign(new Error("socket hang up"), {
            name: "SocketError",
          }),
        }),
      ),
    );
    const delivery = await armedResend(impl);

    const err = await delivery.send("pm@tmeco.com", LINK).then(
      () => null,
      (e: Error) => e,
    );

    expect(err?.message).toContain("SocketError");
    expect(err?.message).not.toContain("unknown");
  });
});

describe("the fetch the resolver reaches for when none is injected", () => {
  it("sends through the global fetch, which is the only one production uses", async () => {
    // Both callers pass one argument, so the default parameter is the only
    // path that ever runs live and the only one every other test skips.
    const spy = vi.fn(
      async () => new Response('{"id":"abc"}', { status: 200 }),
    );
    vi.stubGlobal("fetch", spy);
    try {
      process.env.PASSWORD_RESET_DELIVERY = "resend";
      process.env.RESEND_API_KEY = KEY;
      process.env.PASSWORD_RESET_FROM = FROM;

      const delivery = (await freshResolve())(fakeLog());
      await delivery?.send("pm@tmeco.com", LINK);

      expect(spy).toHaveBeenCalledWith(
        "https://api.resend.com/emails",
        expect.anything(),
      );
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe("text the provider chose, reaching a log we keep", () => {
  it("does NOT carry a provider error name that is not shaped like a label", async () => {
    // The provider picks what it echoes. A proxy or a broken endpoint that
    // reflects the request into its error body would otherwise put the live
    // link into the message the route logs, and the grant is still valid.
    const { impl } = recordingFetch(
      new Response(JSON.stringify({ name: LINK }), { status: 400 }),
    );
    const delivery = await armedResend(impl);

    const err = await delivery.send("pm@tmeco.com", LINK).then(
      () => null,
      (e: Error) => e,
    );

    const published = `${err?.name} ${err?.message} ${err?.stack}`;
    expect(published).toContain("400");
    expect(published).not.toContain(LINK);
    expect(published).not.toContain("sekrit-token");
  });

  it("still reports a provider error name that IS shaped like a label", async () => {
    const { impl } = recordingFetch(
      new Response(JSON.stringify({ name: "validation_error" }), {
        status: 403,
      }),
    );
    const delivery = await armedResend(impl);

    await expect(delivery.send("pm@tmeco.com", LINK)).rejects.toThrow(
      /403.*validation_error/,
    );
  });

  it("does NOT carry a transport code or name that is not shaped like one", async () => {
    for (const cause of [
      { code: LINK },
      { name: LINK },
      { code: "sekrit-token" },
    ]) {
      const { impl } = recordingFetch(() =>
        Promise.reject(Object.assign(new TypeError("fetch failed"), { cause })),
      );
      const delivery = await armedResend(impl);

      const err = await delivery.send("pm@tmeco.com", LINK).then(
        () => null,
        (e: Error) => e,
      );

      const published = `${err?.name} ${err?.message} ${err?.stack}`;
      expect(published).not.toContain(LINK);
      expect(published).not.toContain("sekrit-token");
    }
  });
});

describe("the sender forms a person actually pastes", () => {
  it.each([
    "Texas Metal<noreply@replies.tmeco.com>",
    "<noreply@replies.tmeco.com>",
    "  noreply@replies.tmeco.com  ",
  ])("arms on: %s", async (good) => {
    // All three are what a mail client shows or what comes off the provider's
    // dashboard. Refusing them leaves the flow disarmed with a message saying
    // the value is not shaped like an address, which is not true of any.
    process.env.PASSWORD_RESET_DELIVERY = "resend";
    process.env.RESEND_API_KEY = KEY;
    process.env.PASSWORD_RESET_FROM = good;

    expect((await freshResolve())(fakeLog())).not.toBeNull();
  });
});

describe("resetLinkBase refuses a base that cannot carry a link", () => {
  it.each(["app.tmeco.com", "not a url", "/reset", "javascript:alert(1)"])(
    "is null for %s",
    (bad) => {
      // The one variable in this flow that decides where a live single-use
      // credential is sent. A value that is not an absolute http(s) address
      // either mails the grant somewhere else or renders as plain text.
      process.env.PASSWORD_RESET_LINK_BASE = bad;
      expect(resetLinkBase()).toBeNull();
    },
  );

  it.each(["https://app.tmeco.com", "http://localhost:5173"])(
    "accepts %s",
    (good) => {
      process.env.PASSWORD_RESET_LINK_BASE = good;
      expect(resetLinkBase()).toBe(good);
    },
  );
});

describe("the label allow-list is OUR vocabulary, not the provider's", () => {
  it("drops a name that is merely SHAPED like one, including a key", async () => {
    // A shape test is still redaction, and the provider picks the form it
    // echoes. `re_...` is the shape of this provider's own key.
    const { impl } = recordingFetch(
      new Response(JSON.stringify({ name: KEY }), { status: 401 }),
    );
    const delivery = await armedResend(impl);

    const err = await delivery.send("pm@tmeco.com", LINK).then(
      () => null,
      (e: Error) => e,
    );

    expect(err?.message).toContain("401");
    expect(`${err?.message} ${err?.stack}`).not.toContain(KEY);
  });

  it.each(["validation_error", "rate_limit_exceeded", "service_unavailable"])(
    "keeps a name the provider documents: %s",
    async (name) => {
      const { impl } = recordingFetch(
        new Response(JSON.stringify({ name }), { status: 422 }),
      );
      const delivery = await armedResend(impl);

      await expect(delivery.send("pm@tmeco.com", LINK)).rejects.toThrow(
        new RegExp(`422.*${name}`),
      );
    },
  );
});

describe("the request that carries the link", () => {
  it("refuses to follow a redirect", async () => {
    // A cross-origin redirect strips the Authorization header and keeps the
    // BODY, and the body is the live link.
    const { impl, calls } = recordingFetch(new Response("{}", { status: 200 }));
    const delivery = await armedResend(impl);

    await delivery.send("pm@tmeco.com", LINK);

    expect(calls[0].init.redirect).toBe("error");
  });
});

describe("a link base that is not what it was validated as", () => {
  it("never returns text the URL parser silently dropped", () => {
    // `new URL()` strips control characters while parsing, so the raw string
    // can carry a whole second line that the validation never saw. Mailed, it
    // is a separately clickable address that receives the live grant.
    process.env.PASSWORD_RESET_LINK_BASE =
      "https://app.tmeco.com/#\nhttps://evil.example";

    expect(resetLinkBase() ?? "").not.toContain("evil.example");
  });

  it.each([
    "https://app.tmeco.com@evil.example",
    "https://user:pw@app.tmeco.com",
    "https://app.tmeco.com/?next=1",
    "https://app.tmeco.com/#frag",
    "http://app.tmeco.com",
  ])("refuses %s", (bad) => {
    process.env.PASSWORD_RESET_LINK_BASE = bad;
    expect(resetLinkBase()).toBeNull();
  });

  it("still allows plain http on a local machine", () => {
    process.env.PASSWORD_RESET_LINK_BASE = "http://localhost:5173";
    expect(resetLinkBase()).toBe("http://localhost:5173");
  });
});

describe("senders that would arm a flow the provider then refuses", () => {
  it.each([
    "Texas Metal\r\n<noreply@replies.tmeco.com>",
    "Alice <alice@example.com>, Bob <noreply@replies.tmeco.com>",
    "Texas Metal <noreply@replies.tmeco.com> <second@example.com>",
  ])("stays disarmed for %s", async (bad) => {
    process.env.PASSWORD_RESET_DELIVERY = "resend";
    process.env.RESEND_API_KEY = KEY;
    process.env.PASSWORD_RESET_FROM = bad;
    const log = fakeLog();

    expect((await freshResolve())(log)).toBeNull();
    expect(log.error).toHaveBeenCalled();
  });
});

describe("which failures say the provider refused", () => {
  // The route gives a request back to the throttle only when the provider
  // answered and said no. A deadline or a dropped connection can still have
  // delivered the email, so those must NOT carry the refusal type.
  it("types a 4xx answer as a refusal", async () => {
    for (const status of [403, 422, 429]) {
      const { impl } = recordingFetch(new Response("", { status }));
      const delivery = await armedResend(impl);
      const { ResetSendRefused } = await import("./reset-delivery");

      const err = await delivery.send("pm@tmeco.com", LINK).then(
        () => null,
        (e: unknown) => e,
      );

      expect(err).toBeInstanceOf(ResetSendRefused);
      expect((err as Error).name).toBe("ResetSendRefused");
      expect((err as Error).message).toContain(String(status));
    }
  });

  it("does NOT type a 5xx answer as a refusal, because the provider cannot say it sent nothing", async () => {
    for (const status of [500, 502, 503]) {
      const { impl } = recordingFetch(new Response("", { status }));
      const delivery = await armedResend(impl);
      const { ResetSendRefused } = await import("./reset-delivery");

      const err = await delivery.send("pm@tmeco.com", LINK).then(
        () => null,
        (e: unknown) => e,
      );

      expect(err).toBeInstanceOf(Error);
      expect(err).not.toBeInstanceOf(ResetSendRefused);
      expect((err as Error).message).toContain(String(status));
    }
  });

  it("does NOT type a transport failure as a refusal", async () => {
    for (const fail of [
      () =>
        Promise.reject(
          new DOMException("The operation timed out", "TimeoutError"),
        ),
      () => Promise.reject(new TypeError("fetch failed")),
    ]) {
      const { impl } = recordingFetch(fail);
      const delivery = await armedResend(impl);
      const { ResetSendRefused } = await import("./reset-delivery");

      const err = await delivery.send("pm@tmeco.com", LINK).then(
        () => null,
        (e: unknown) => e,
      );

      expect(err).toBeInstanceOf(Error);
      expect(err).not.toBeInstanceOf(ResetSendRefused);
    }
  });
});
