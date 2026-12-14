import { beforeEach, describe, expect, it, vi } from "vitest";

// The sign up event recorded when SSO creates an account through Better Auth,
// without a database or an identity provider.

const { captureEvent, update } = vi.hoisted(() => ({
  captureEvent: vi.fn(),
  update: vi.fn(),
}));

vi.mock("@/lib/api/captureEvent", () => ({ default: captureEvent }));
vi.mock("@linkwarden/prisma", () => ({
  prisma: {
    user: { update },
    $extends: () => ({}),
  },
}));

beforeEach(() => {
  captureEvent.mockClear();
  update.mockReset();
});

describe("SSO sign ups", () => {
  it("records a sign up under the account SSO created, with the request's app", async () => {
    vi.stubEnv("BETTER_AUTH_SECRET", "sso-sign-up-analytics-test-secret");

    const { auth } = await import("@/lib/api/auth");

    // The full database row, which Better Auth's user object leaves fields out of
    const createdUser = {
      id: 9,
      name: "Private Name",
      email: "private@example.com",
      shareUsageAnalytics: true,
    };
    update.mockResolvedValue(createdUser);

    await auth.options.databaseHooks.user.create.after(
      { id: "9", name: "Private Name", email: "private@example.com" } as any,
      {
        request: new Request("http://127.0.0.1:3000/api/v1/auth/callback/x", {
          headers: { "user-agent": "Mozilla/5.0" },
        }),
      } as any
    );

    expect(update).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: 9 } })
    );
    expect(captureEvent).toHaveBeenCalledTimes(1);
    expect(captureEvent).toHaveBeenCalledWith({
      req: {
        headers: { "user-agent": "Mozilla/5.0", authorization: undefined },
      },
      user: createdUser,
      event: "signed_up",
      properties: { method: "sso" },
    });
  });
});
