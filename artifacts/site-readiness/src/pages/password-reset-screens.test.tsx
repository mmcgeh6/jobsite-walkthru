import { describe, it, expect, afterEach, vi } from "vitest";
import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import {
  renderWithClient,
  stubFetch,
  jsonResponse,
  errorResponse,
} from "@/test/utils";
import { ForgotPassword } from "./forgot-password";
import { ResetPassword } from "./reset-password";
import { MIN_PASSWORD_LENGTH } from "./reset-password";

/**
 * The two screens somebody reaches when they cannot sign in.
 *
 * Against a stubbed fetch rather than a mocked client, per this package's
 * harness rule: mocking the generated hook would turn loading, error and
 * success into props set by the test instead of states the component reaches.
 */
afterEach(() => {
  vi.unstubAllGlobals();
  window.history.replaceState({}, "", "/");
});

describe("asking for a reset link", () => {
  it("sends the address and then makes no promise the server did not make", async () => {
    const fetchStub = stubFetch(() =>
      jsonResponse(
        { message: "If that address has an account..." },
        { status: 202 },
      ),
    );
    renderWithClient(<ForgotPassword />);

    await userEvent.type(screen.getByLabelText(/email/i), "pm@tmeco.com");
    await userEvent.click(screen.getByRole("button", { name: /send reset/i }));

    await screen.findByText(/check your email/i);
    // "If that address has an account" and not "we sent you an email": the
    // server answers the same way for an address without one, so the stronger
    // sentence would sometimes be false.
    expect(screen.getByText(/if that address has an account/i)).toBeVisible();
    expect(
      screen.getByText(/if that address has an account/i),
    ).toHaveTextContent(
      "If that address has an account, a reset link is on its way. The link works once and stops working after an hour.",
    );
    // Past five sent in an hour the server answers the same way and sends
    // nothing, so the line read when nothing came has to name the limit.
    expect(screen.getByText(/nothing arrived/i)).toHaveTextContent(
      "Nothing arrived? It may not be the address on your account, or the address may have reached its limit for the hour. Your administrator can reset it for you.",
    );
    expect(fetchStub.calls).toHaveLength(1);
    expect(fetchStub.calls[0].url).toContain("/auth/forgot-password");
    expect(JSON.parse(String(fetchStub.calls[0].body))).toMatchObject({
      email: "pm@tmeco.com",
    });
  });

  it("says reset is switched off when the deployment has no delivery", async () => {
    stubFetch(() => errorResponse(503, "not available"));
    renderWithClient(<ForgotPassword />);

    await userEvent.type(screen.getByLabelText(/email/i), "pm@tmeco.com");
    await userEvent.click(screen.getByRole("button", { name: /send reset/i }));

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent(/not switched on/i);
    // It must NOT claim a link is coming, which is what the success branch says.
    expect(screen.queryByText(/on its way/i)).toBeNull();
  });

  it("stops promising a link once it says nothing can send one", async () => {
    // Regression: found by live QA against production on 2026-09-03.
    // Both sentences were on screen together, one directly above the other:
    // "we will send you a link" and "reset is not switched on yet". The
    // existing tests could not see it, because they checked that the refusal
    // appears and that the success copy does not, never that the standing
    // promise survives the refusal.
    stubFetch(() => errorResponse(503, "not available"));
    renderWithClient(<ForgotPassword />);

    expect(screen.getByText(/we will send you a link/i)).toBeVisible();

    await userEvent.type(screen.getByLabelText(/email/i), "pm@tmeco.com");
    await userEvent.click(screen.getByRole("button", { name: /send reset/i }));

    await screen.findByRole("alert");
    expect(screen.queryByText(/we will send you a link/i)).toBeNull();
  });

  it("reads a stray 429 as a server fault, because this route no longer throttles out loud", async () => {
    // A throttled account now gets the same 202 as any other address. Naming
    // the limit on a 429 would say the account exists, so there is no such
    // branch to reach.
    stubFetch(() => errorResponse(429, "too many"));
    renderWithClient(<ForgotPassword />);

    await userEvent.type(screen.getByLabelText(/email/i), "pm@tmeco.com");
    await userEvent.click(screen.getByRole("button", { name: /send reset/i }));

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent(
      "Something went wrong at our end. Try again in a moment.",
    );
    expect(alert).not.toHaveTextContent(/too many/i);
  });

  it("refuses an empty address without a request", async () => {
    const fetchStub = stubFetch(() => jsonResponse({}, { status: 202 }));
    renderWithClient(<ForgotPassword />);

    await userEvent.click(screen.getByRole("button", { name: /send reset/i }));

    expect(await screen.findByText(/enter your email/i)).toBeVisible();
    expect(fetchStub.calls).toHaveLength(0);
  });
});

describe("setting a new password", () => {
  function atLink(token: string | null) {
    window.history.replaceState(
      {},
      "",
      token === null ? "/reset-password" : `/reset-password?token=${token}`,
    );
  }

  it("says the link is incomplete when it carries no token", async () => {
    atLink(null);
    renderWithClient(<ResetPassword />);

    expect(await screen.findByText(/link incomplete/i)).toBeVisible();
    // No password field: asking somebody to type one and then refusing it for
    // a reason that is not about what they typed is the worse screen.
    expect(screen.queryByLabelText(/new password/i)).toBeNull();
  });

  it("states the floor the server actually applies", () => {
    // The literal, not the constant. An expectation derived from the value
    // under test moves with it: lowering the floor to six would change the
    // code, the message and the assertion together and nothing would go red.
    expect(MIN_PASSWORD_LENGTH).toBe(12);
  });

  it("refuses one character under the floor, without asking the server", async () => {
    atLink("a-token");
    const fetchStub = stubFetch(() => new Response(null, { status: 204 }));
    renderWithClient(<ResetPassword />);

    // Eleven, the boundary. A five character password is refused by a floor of
    // six as well, so it cannot tell a correct floor from a lowered one.
    await userEvent.type(screen.getByLabelText(/new password/i), "12345678901");
    await userEvent.click(
      screen.getByRole("button", { name: /set password/i }),
    );

    expect(await screen.findByText(/12 characters/)).toBeVisible();
    expect(fetchStub.calls).toHaveLength(0);
  });

  it("accepts exactly the floor", async () => {
    atLink("a-token");
    const fetchStub = stubFetch(() => new Response(null, { status: 204 }));
    renderWithClient(<ResetPassword />);

    await userEvent.type(
      screen.getByLabelText(/new password/i),
      "123456789012",
    );
    await userEvent.click(
      screen.getByRole("button", { name: /set password/i }),
    );

    await waitFor(() => expect(fetchStub.calls).toHaveLength(1));
  });

  it("takes the token out of the address once it has it", async () => {
    // A reset link left in the address bar outlives the reset: it stays in
    // history and rides along as a Referer on anything loaded afterwards.
    atLink("the-real-token");
    stubFetch(() => new Response(null, { status: 204 }));
    renderWithClient(<ResetPassword />);

    await screen.findByLabelText(/new password/i);
    expect(window.location.search).toBe("");
  });

  it("offers a new link when the one used is spent", async () => {
    atLink("a-token");
    stubFetch(() => errorResponse(400, "expired"));
    renderWithClient(<ResetPassword />);

    await userEvent.type(
      screen.getByLabelText(/new password/i),
      "a-long-enough-password",
    );
    await userEvent.click(
      screen.getByRole("button", { name: /set password/i }),
    );

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent(/expired or has already been used/i);
    expect(
      screen.getByRole("link", { name: /ask for a new link/i }),
    ).toBeVisible();
  });

  it("confirms, and says the other sessions are gone", async () => {
    atLink("a-token");
    const fetchStub = stubFetch(() => new Response(null, { status: 204 }));
    renderWithClient(<ResetPassword />);

    await userEvent.type(
      screen.getByLabelText(/new password/i),
      "a-long-enough-password",
    );
    await userEvent.click(
      screen.getByRole("button", { name: /set password/i }),
    );

    await screen.findByText(/password changed/i);
    expect(screen.getByText(/signed out everywhere else/i)).toBeVisible();
    expect(fetchStub.calls[0].url).toContain("/auth/reset-password");
  });

  it("sends the token from the address, not one it invented", async () => {
    atLink("the-real-token");
    const fetchStub = stubFetch(() => new Response(null, { status: 204 }));
    renderWithClient(<ResetPassword />);

    await userEvent.type(
      screen.getByLabelText(/new password/i),
      "a-long-enough-password",
    );
    await userEvent.click(
      screen.getByRole("button", { name: /set password/i }),
    );

    await waitFor(() => expect(fetchStub.calls).toHaveLength(1));
    // The field, not a substring of the body: a substring would also match the
    // token appearing somewhere it should not, such as the password.
    expect(JSON.parse(String(fetchStub.calls[0].body))).toMatchObject({
      token: "the-real-token",
    });
  });
});
