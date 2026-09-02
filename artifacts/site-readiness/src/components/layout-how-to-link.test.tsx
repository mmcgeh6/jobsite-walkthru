import { describe, expect, it, afterEach, vi } from "vitest";
import { screen } from "@testing-library/react";
import { Layout } from "@/components/layout";
import {
  jsonResponse,
  pendingForever,
  renderWithClient,
  stubFetch,
} from "@/test/utils";

const ME = "/api/auth/me";
const USER = { id: 8, name: "Ryan Williamson", email: "ryan@tmeco.com" };

/**
 * The guide is reachable from every signed-in screen through the header, and
 * only once the header knows who is signed in: it sits in the same block as
 * Sign Out, so the header stays identical while the session probe is pending
 * rather than flashing a control in and out.
 */
describe("the How To link in the header", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("points at the guide once the user has loaded", async () => {
    stubFetch((url) => {
      if (url === ME) return jsonResponse({ user: USER });
      return jsonResponse({});
    });
    renderWithClient(
      <Layout>
        <p>content</p>
      </Layout>,
    );
    const link = await screen.findByRole("link", {
      name: /how to use this app/i,
    });
    expect(link).toHaveAttribute("href", "/how-to");
  });

  it("is absent while the session is still being checked", () => {
    stubFetch(() => pendingForever());
    renderWithClient(
      <Layout>
        <p>content</p>
      </Layout>,
    );
    expect(
      screen.queryByRole("link", { name: /how to use this app/i }),
    ).toBeNull();
  });
});
